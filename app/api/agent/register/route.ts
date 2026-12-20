import { NextRequest, NextResponse } from "next/server";
import { registerServer } from "@/lib/alerts/host";
import { hostDetails } from "@/lib/alerts/host-rules";
import { signAgentToken, validateAgentSecret } from "@/lib/auth/jwt";
import { Decimal } from "@prisma/client/runtime/library";
import type {
  AgentRegistrationRequest,
  AgentRegistrationResponse,
  ApiResponse,
} from "@neon/shared";

/** A whole number of seconds, or null for agents that don't send it. */
function heartbeatInterval(value: unknown): number | null {
  return Number.isInteger(value) && (value as number) > 0 ? (value as number) : null;
}

export async function POST(request: NextRequest) {
  try {
    // Validate agent secret
    const agentSecret = request.headers.get("x-agent-secret");
    if (!validateAgentSecret(agentSecret)) {
      return NextResponse.json<ApiResponse>(
        { success: false, error: "Invalid or missing agent secret" },
        { status: 401 },
      );
    }

    // Parse request body
    const body: AgentRegistrationRequest = await request.json();
    const { serverName, serverInfo, agentVersion } = body;

    if (!serverName || !serverInfo) {
      return NextResponse.json<ApiResponse>(
        {
          success: false,
          error: "Missing required fields: serverName, serverInfo",
        },
        { status: 400 },
      );
    }

    console.log(
      `[Agent Register] Registering agent: ${serverName} (v${agentVersion})`,
    );

    // Saves the server, sending H4 or H5 if its OS or Docker version changed.
    const server = await registerServer(
      serverName,
      {
        hostname: serverInfo.hostname,
        cpuCores: serverInfo.cpuCores,
        totalMemoryGb: new Decimal(serverInfo.totalMemoryGb.toFixed(2)),
        totalDiskGb: new Decimal(serverInfo.totalDiskGb.toFixed(2)),
        osVersion: serverInfo.osVersion,
        heartbeatIntervalSeconds: heartbeatInterval(serverInfo.heartbeatIntervalSeconds),
      },
      hostDetails(serverInfo),
    );

    // Generate JWT token
    const token = await signAgentToken({
      serverId: server.id,
      serverName: server.name,
    });

    console.log(
      `[Agent Register] Agent registered successfully: ${serverName} (id: ${server.id})`,
    );

    return NextResponse.json<ApiResponse<AgentRegistrationResponse>>({
      success: true,
      data: {
        serverId: server.id,
        token,
      },
    });
  } catch (error) {
    console.error("[Agent Register] Error:", error);
    return NextResponse.json<ApiResponse>(
      { success: false, error: "Registration failed" },
      { status: 500 },
    );
  }
}
