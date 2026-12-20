import { NextRequest, NextResponse } from 'next/server';
import { validateThresholds } from '@/lib/alerts/resource-rules';
import { saveThresholds } from '@/lib/alerts/resources';

// A server's resource alert thresholds (docs/alerts.md section 7.2).
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const serverId = Number(id);
  if (!Number.isInteger(serverId)) {
    return NextResponse.json({ error: 'Invalid server ID' }, { status: 400 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'The request body must be JSON.' }, { status: 400 });
  }

  const result = validateThresholds(body);
  if (!result.ok) {
    return NextResponse.json({ errors: result.errors }, { status: 400 });
  }

  try {
    if (!(await saveThresholds(serverId, result.thresholds))) {
      return NextResponse.json({ error: 'Server not found' }, { status: 404 });
    }
  } catch (error) {
    console.error('Error saving thresholds:', error);
    return NextResponse.json({ error: 'Failed to save thresholds' }, { status: 500 });
  }
  return NextResponse.json(result.thresholds);
}
