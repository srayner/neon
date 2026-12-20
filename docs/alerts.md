# Neon Alerts Specification

This document defines every alert Neon can send, what each one means, how
severe it is, how it behaves over time, where it is decided and how it is
tested. It is the source of truth: the code and its tests must follow it.
When behaviour needs to change, change this document first.

**Status:** the alert engine (sections 4, 5 and 7.1), the agent's
fact reporting (section 2), the container alerts (C1 to C7), the host
alerts (H1 to H6) and the resource alerts (R1 to R3) are built. The S alerts
are not built yet.

---

## 1. Delivery

Alerts are sent as push notifications through a self-hosted
[ntfy](https://ntfy.sh) server, configured with `NTFY_URL`, `NTFY_TOPIC` and
`NTFY_TOKEN` (see the [README](../README.md)).

---

## 2. Where alerts are decided

**The agent reports facts. The Neon server decides alerts.**

### The agent

The agent runs on each server. It collects what it sees and sends it to
Neon. It does not decide severity, open or resolve alerts, or send
notifications.

| Fact | Sent |
|---|---|
| Server details, including OS and Docker version, and the agent's heartbeat interval | When the agent registers (on start, and when its token is renewed) |
| Heartbeat, with whether it can reach Docker | Every 60 seconds |
| Metrics (CPU, memory, disk) | On a schedule |
| The full list of containers and their state | On a schedule, and whenever Docker reports a container change |
| Gaps in its view of Docker (from when to when) | When it reconnects, and again until Neon accepts them |

Docker sends several events for a single action (one `docker stop` produces
`kill`, `stop` and `die`). The agent uses Docker events only as a prompt to
read the containers' current state; it does not forward each event as a
separate fact. The server never counts Docker events. Events that change
nothing, such as the `exec_*` events of every health check run, do not prompt
a read. While one read is in progress, further events lead to one more read
after it, not one each.

Whether the agent can reach Docker is sent with every heartbeat rather than
only when it changes, so one failed send cannot lose a change. Neon records
the time the value last changed.

For each container that is not running, the list says why it last stopped,
as facts for the server to interpret: the exit code, whether the kernel's
out-of-memory killer ended it, Docker's restart count, and whether Docker
reported a `docker stop` or `docker kill` (including `docker rm -f`) just
before the exit. Docker reports these before the exit, so the agent tells
them apart by order, with no time window.

### The server

The Neon server holds every rule in this document. It compares each new fact
with what it already knows, opens and resolves alerts, makes sure an open
alert does not fire again, records activity and sends notifications.

Reasons:

- Some alerts can only be seen by the server: if an agent goes silent (H1),
  it cannot report that itself.
- The server keeps alerts in its database, so they survive restarts of either
  the agent or the server.
- All the rules are in one place, so they are tested in one place.
- The ntfy credentials stay on the server.

---

## 3. Alert IDs

Every alert has a short ID made of a category letter and a number, e.g. `C1`.

| Letter | Category |
|---|---|
| C | Containers |
| H | Host and agent |
| R | Server resources |
| S | Security |

Rules:

- **IDs never change and are never reused.** If an alert is dropped, its ID
  is retired and left as a gap.
- **A new alert takes the next free number in its category.**
- Tests, alert messages and discussions refer to alerts by ID.

---

## 4. Severity

Each alert ID has one fixed severity. Severity decides the ntfy priority,
which decides how the phone reacts.

| Severity | Meaning | ntfy priority | On the phone |
|---|---|---|---|
| Critical | Something is down | 5 (max) | Pop-up, sound, long vibration |
| Warning | Degraded or at risk | 3 (default) | Sound, short vibration |
| Info | Worth knowing, nothing to do | 2 (low) | Silent; shows in the notification drawer |

Priority levels are as described in the ntfy documentation
(<https://docs.ntfy.sh/publish/#message-priority>).

---

## 5. Conditions, events and the alert record

Every alert is one of two kinds.

### Conditions

A **condition** is a problem that stays true until something changes, such as
a container being down.

- When the problem starts, the alert **opens** and a notification is sent at
  the alert's severity.
- While the alert is open, it is **not sent again**, however many times the
  underlying signal repeats.
- When the problem clears, the alert **resolves** and a "resolved"
  notification is sent at Info priority.
- Every condition has a resolved notification. There are no separate
  "recovered" or "back online" alerts.
- There is at most one open alert per alert ID per subject (a container,
  service or server).

### Events

An **event** is a one-off fact with nothing to fix, such as a new container
appearing. It sends one notification and has no resolved notification.

### The alert record

Every alert, condition or event, is stored as an **alert record** in Neon's
database. It holds:

- the alert ID (e.g. `C1`) and its severity
- what it is about: the server, and the container or service where relevant
- the message
- its status: **open** or **resolved** for conditions; events are recorded
  as resolved straight away
- when it opened and, for conditions, when it resolved
- its notifications (one when it opens and, for conditions, one when it
  resolves), each with a status of **pending**, **sent** or **failed**, the
  number of attempts and the last error

Neon's activity timeline records an entry when an alert opens and when it
resolves, linked to the alert record.

### The scheduled check

Neon runs one check every 30 seconds, inside Neon itself, started from
Next.js's startup hook (`instrumentation.ts`). It needs no separate cron job.
Each run:

1. Looks for servers whose heartbeats have stopped (H1, see section 7.3).
2. Resolves crash loops (C2) for services that have stayed up for the
   crash-loop window.
3. Sends pending notifications.

Each step runs even if an earlier one fails, so a fault in one step never
stops notifications being sent. The failures are logged.

### Sending notifications

Notifications are only ever sent by the scheduled check. Nothing sends one
directly.

1. When an alert opens or resolves, its notification is saved as
   **pending**.
2. The scheduled check sends pending notifications oldest first, so a
   resolved notification never arrives before its opening one.
3. A notification that is delivered is marked **sent**. One that is not
   stays pending and is tried again on the next check.
4. A notification still not delivered 1 hour after it was created is marked
   **failed** and not tried again. This stops a backlog flooding the phone
   when ntfy comes back after a long outage. The alert itself is still
   recorded in Neon.

Every notification states the time the change happened, in UTC (e.g.
"atlas down at 14:02 UTC on 24 Nov 2026"), so a notification that arrives
late does not mislead. Times are stored in UTC; Neon's web pages can show
them in UTC or the browser's local time. The Alerts
section of the Settings page shows how many notifications have failed.

### Subjects that are recreated

A deploy replaces a container with a new one that has a new Docker ID.
Container alerts are therefore about the **service** (the Docker Compose
project and service name), or the container name for containers not run by
Compose, not about the Docker container ID. An alert opened for a service
can be resolved by its replacement container.

Each service is expected to have one container (no replicas). During a
deploy Docker briefly lists two, the new one before the old one is removed;
the service then stands for its running container, or if none runs, the one
that stopped most recently.

---

## 6. Alert catalogue

### C: Containers

| ID | Alert | Kind | Fires when | Resolves when | Severity |
|---|---|---|---|---|---|
| C1 | Container down | Condition | A running container stops running, for any reason. This includes a container stopped on purpose, and a container that stopped and started again between two reports. The message says why: stopped, killed, out of memory, crashed (with exit code), or exited (code 0, nobody asked it to stop). Not raised when a `task` service (label `neon.type=task`) exits by itself with code 0: a finished job is not down. | The container is running again | Critical |
| C2 | Crash loop | Condition | A container keeps crashing and restarting | The container stays up | Critical |
| C3 | Unhealthy | Condition | A container's health check reports unhealthy. Only applies to containers with a health check. | The health check reports healthy, or the service runs a container with no health check (a deploy removed it) | Warning |
| C4 | Paused | Condition | A container is paused | The container is unpaused | Info |
| C5 | Container removed | Event | A service Neon knew about is reported with no container, other than being replaced by a deploy. Any C1 to C4 still open for the service resolves. Neon still remembers the service, so if it comes back it is not new. A deploy that removes the old container before starting the new one may or may not send C5: see the notes. | — | Info |
| C6 | New container | Event | A container for a service Neon has not seen before on that server appears. A service coming back after C5 is not new. | — | Info |
| C7 | Service version changed | Event | A service is running a different image version from the one it last ran, including one it ran before C5. The version is the one Neon already shows for the service, taken from the image tags. | — | Info |

### H: Host and agent

| ID | Alert | Kind | Fires when | Resolves when | Severity |
|---|---|---|---|---|---|
| H1 | Server offline | Condition | Neon stops receiving heartbeats from a server's agent | Heartbeats arrive again | Critical |
| H2 | Docker unreachable | Condition | The agent is running but cannot talk to Docker | The agent can talk to Docker again | Critical |
| H3 | Monitoring gap | Event | The agent lost its connection to Docker for a while, so changes may have been missed. The message says how long. Sent for each gap the agent reports, even when H2 covered the same outage. | — | Warning |
| H4 | OS version changed | Event | A server reports a different operating system version or kernel from before | — | Info |
| H5 | Docker version changed | Event | A server reports a different Docker version from before | — | Info |
| H6 | New server | Event | Neon processes a server's first container report, e.g. "New server detected: server4 (12 containers)" | — | Info |

### R: Server resources

| ID | Alert | Kind | Fires when | Resolves when | Severity |
|---|---|---|---|---|---|
| R1 | Disk nearly full | Condition | Disk usage goes above a threshold | Disk usage falls back below it | Warning |
| R2 | Memory high | Condition | Memory usage stays above a threshold | Memory usage falls back below it | Warning |
| R3 | CPU high | Condition | CPU usage stays above a threshold | CPU usage falls back below it | Warning |

### S: Security

| ID | Alert | Kind | Fires when | Resolves when | Severity |
|---|---|---|---|---|---|
| S1 | Security issues found | Condition | A scan of an image finds at least one fixable issue | A later scan of that image finds no fixable issues | Warning |
| S2 | Security issues changed | Event | A scan of an image whose S1 is open finds a different set of fixable issues: some new, some fixed, or both | — | Info |

### Notes

- **C1 and manual stops.** Stopping a container on purpose raises C1. This is
  deliberate, and stopping a container is the main way to check that alerting
  works.
- **Deploys.** There is no grace period: C1 opens on every stop, including
  the old container being stopped during a deploy. A deploy that changes the
  version therefore sends, in order: C1 Container down, C1 resolved when the
  new container is running, and C7 Service version changed (e.g. "atlas
  0.17.6 → 0.17.7").
- **The agent runs in Docker.** Stopping Docker stops the agent too, so
  Neon sees no heartbeats: that is H1, not H2. H2 and H3 cover the agent
  running but unable to use Docker, such as a hung daemon or a socket it
  can't open. A downtime of the agent or its host is covered by H1 alone; a
  shorter one than H1's threshold sends nothing, as the agent reads every
  container again when it starts.
- **H4 and H5** compare each registration with the stored values: the host's
  OS (as Docker reports it, e.g. "Ubuntu 24.04.1 LTS"), kernel and Docker
  version. The agent's own container release is not the host's and is never
  compared. The agent reads the host's details from Docker; when it can't
  (no Docker version, or "Unknown"), the registration keeps the stored
  details and sends nothing. A value Neon didn't have before (a new server,
  or an agent too old to send it) has nothing to compare with either.
- **First sighting.** The first time Neon hears from a server (typically when
  the agent is installed on a new server), it sends H6 and records the
  server's OS version, Docker version, containers and service versions
  without sending H4, H5, C6 or C7. Agent restarts, server reboots, Neon
  restarts and reconnections are not first sightings.
  - For the container alerts, a server is first sighted when Neon processes
    its first container report, and Neon records that it has. Servers Neon
    knew before the container alerts were built count as first sighted once,
    so building them sent no C6 or C7.
- **Crash loops (C1 and C2).** While C2 is open for a service, C1 is not
  raised for it. Before the loop is detected, each crash raises C1 and each
  restart resolves it. Once C2 opens, further crashes send nothing. C2
  resolves when the service has stayed up for the crash-loop window. If the
  service stays down while C2 is open, C2 stays open.
  - A crash is an exit nobody asked for (no `docker stop` or `docker kill`
    before it). Crashes between two reports are counted from Docker's
    restart count, which rises only for restart-policy restarts.
  - Only crashes Neon saw happen count. A container Neon has not seen
    before (the first report from a server, a new service, a deploy's new
    container) brings none of its earlier restarts with it.
  - The scheduled check (section 5) resolves C2, so it doesn't wait for the
    next container report.
- **Deploys, as Docker does them.** Recorded with Docker 29.6.2 and Compose
  5.3.1 (`lib/alerts/fixtures/compose-redeploy.json`): Compose creates the
  new container first, then stops and removes the old one, then renames and
  starts the new one. Every report during a deploy therefore lists a
  container for the service, which is how a deploy is told apart from a
  removal (C5) without a time window.
- **Deploys that remove the container first.** A deploy can instead stop
  and remove the old container, then start a new one (`stop`, `rm -f`,
  `up -d`). The alerts then depend on which steps a report happens to
  see, as the agent reads the containers again after each Docker event:
  C1 if a report sees the container stopped, C5 if one sees the service
  with no container. Either may or may not appear, and there is no wait to
  make them consistent. Whatever the reports see, any C1 resolves, and C7
  is sent when the new version runs.
- **Known limits of the container alerts.** Not handled, as none is how
  Neon's servers are run:
  - **Agents older than 0.6.0** don't report restart counts or stop
    requests. Upgrade the agents before Neon.
  - **One-off containers** (`docker compose run`) share their service's
    labels, so Neon takes them for the service itself and may raise C1.
  - **Images from a registry with a port** (`host:5000/app:1.2`): the
    version is read wrongly, so C7 isn't sent for them.
  - **A container that exits and is removed at once** (`docker run --rm`,
    `auto_remove`) may be seen only as gone: C5 instead of C1, as the
    agent reads state and can miss one that lasts a moment.
  - **Very large reports:** each report's alerts run in one database
    transaction, limited to Prisma's default 5 seconds. A report that takes
    longer fails and is retried in full by the next one.
- **Security (S1 and S2).** These come from Trivy scan data, produced by the
  "Vulnerability scanning" milestone.
  - **Only fixable issues count**, whatever their severity. An issue is
    fixable when Trivy reports a version that fixes it. Issues with no fix
    never raise or change an alert.
  - **The subject is the image on a server.** Images are matched by name,
    not tag, so a deploy's new version is compared with the old one.
  - **One S1 per image covers all its fixable issues**, e.g. "atlas: 4
    fixable security issues (1 high, 3 medium)". The first scan of an image
    raises S1 if it finds any.
  - **Each scan of an image sends at most one notification:**

    | Scan result | Notification |
    |---|---|
    | Fixable issues found, no S1 open for the image | S1 opens |
    | S1 open, set of fixable issues changed | S2, e.g. "atlas: 2 new, 3 fixed, 5 remaining" |
    | S1 open, nothing changed | None |
    | S1 open, no fixable issues left | S1 resolved |

  - **S1 is always Warning**, whatever the severity of the findings; the
    message gives the counts by severity. Critical is kept for things that
    are down; a vulnerability needs fixing soon, not within minutes.

---

## 7. Settings

Alert rules use settings stored in Neon's database and changed from within
the app. Defaults apply until they are changed.

### 7.1 Alert rules (Settings page)

These apply to every server.

| Setting | Default | Used by |
|---|---|---|
| Crash loop: number of crashes | 3 | C2 |
| Crash loop: time window | 5 minutes | C2 opens when the service crashes this many times within the window, and resolves when it has stayed up for the window |
| Missed heartbeats before a server is offline | 5 (at least 2) | H1 |
| How long memory or CPU must stay high | 10 minutes | R2, R3 |

### 7.2 Alert thresholds (server details page)

Each server has its own thresholds. Leaving one blank turns that alert off
for that server.

| Threshold | Default | Used by |
|---|---|---|
| Disk usage | 90% | R1 |
| Memory usage | 90% | R2 |
| CPU usage | 90% | R3 |

### 7.3 How the settings are applied

- **H1.** The heartbeat interval is set on each agent (`HEARTBEAT_INTERVAL`,
  default 60 seconds), and the agent sends it to Neon when it registers. H1
  opens when no heartbeat has arrived for the number of missed heartbeats
  times that server's interval (5 minutes at the defaults), and resolves when
  a heartbeat arrives.
  - The agent waits a full interval after each heartbeat finishes before
    sending the next, so heartbeats arrive slightly more than one interval
    apart. That is why missed heartbeats must be at least 2: at 1, H1 would
    open and resolve on a healthy server.
  - Neon records the time each heartbeat arrives. Servers whose agent sent
    no interval (older than 0.6.0) are taken to use 60 seconds.
  - Because H1 opens when something does *not* happen, the scheduled check
    (section 5) looks at every server every 30 seconds.
  - Missed heartbeats are counted from whichever is later: the last heartbeat
    (or, for a server that hasn't sent one yet, when Neon added it) or the
    time Neon started. Neon only counts heartbeats it missed while it
    was running to receive them, so a restart of Neon itself does not raise
    H1 for every server.
  - The pages show a server as Offline by this same rule, or while its H1 is
    open (one function, `lib/alerts/offline.ts`). So after a restart of Neon a
    server that was offline still shows Offline, and the label and H1 can
    only disagree for up to 30 seconds while the check catches up. Neon
    stores no status.
- **R1.** Opens on the first reading above the disk threshold and resolves on
  the first reading at or below it. Disk usage changes slowly, and a filling
  disk should not wait.
- **R2 and R3.** Open when every reading has been above the threshold for the
  set time, and resolve when every reading has been at or below it for the
  same time. Waiting in both directions stops a value hovering around the
  threshold from sending repeated alerts.
  - "For the set time" means the latest reading taken at or before the set
    time ago, and every reading since. Until a server has a reading that old
    (a new server), R2 and R3 stay as they are.
- **Readings, not arrivals.** Each reading is judged at the time the agent
  took it, so readings the agent kept while it couldn't reach Neon count at
  their own times, and the notification gives the time of the reading that
  made the change. While no readings arrive (a server offline), the R alerts
  neither open nor resolve.
- **Changing a threshold** applies from the next reading, judged against the
  readings Neon already has: lowering the CPU threshold below usage that has
  been above it for the set time opens R3 on the next reading. Clearing a
  threshold turns the alert off and resolves it if it is open.
- **Disk usage** is the total across every filesystem the agent sees, as
  Neon shows it. One full filesystem can be hidden by a large empty one, so
  R1 may not fire for it.

---

## 8. Testing

Every alert ID has tests, and every test names the alert ID and the rule it
checks. An alert is not done until all three layers pass.

### 8.1 Server rules (automated)

The server's alert rules are tested on their own, without Docker or a
network: given what Neon knew before and a new fact, check which alerts open,
resolve or stay quiet. Every row of the catalogue and every rule in section 5
(no repeat while open, one open alert per subject, resolved notification,
subjects that are recreated) has at least one test.

### 8.2 Agent reporting (automated, against real Docker)

A test script drives a real Docker daemon and checks what the agent reports:

- stopping, killing and removing a container
- a container that crashes, and one that keeps crashing under a restart
  policy
- a health check that fails, then passes
- pausing and unpausing
- a burst of containers starting at once
- the agent losing and regaining its connection to Docker

Where tests need Docker's event sequences as input, they use sequences
recorded from a real Docker daemon, with the Docker version noted. They are
never written by hand.

### 8.3 End to end (manual)

Each alert ID has a short manual check that ends with the notification on
the phone at the right priority, and its resolved notification for
conditions. The first one is: stop a container, receive C1; start it again,
receive C1 resolved.

---

## 9. Open questions

Questions that must be decided, and this document updated, before the
related alerts are built.

None at present.
