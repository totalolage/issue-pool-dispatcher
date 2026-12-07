import { Database } from "bun:sqlite";
import { PoolError } from "./errors";

export interface Assignment {
  readonly number: number;
  readonly phase: "claiming" | "starting" | "assigned";
  readonly threadId: string | null;
}

export interface OrphanObservation {
  readonly observedAt: number;
  readonly reported: number;
}

export interface ManualOverride {
  readonly event: number;
  readonly removalEvent: number;
  readonly actorId: number;
  readonly recordedAt: number;
}

export interface StoreStatus {
  readonly assignments: ReadonlyArray<Assignment>;
  readonly pendingCleanups: ReadonlyArray<{ readonly number: number }>;
  readonly parkedApprovals: ReadonlyArray<{
    readonly event: number;
    readonly issue: number;
    readonly authorized: boolean;
    readonly applied: boolean;
  }>;
  readonly orphans: ReadonlyArray<{
    readonly slot: number;
    readonly observedAt: number;
    readonly reported: boolean;
  }>;
  readonly manualOverrides: ReadonlyArray<ManualOverride & { readonly issue: number | null }>;
}

export class PoolStore {
  private readonly db: Database;
  private readonly repoId: number;

  constructor(path: string, repoId: number, readonly = false) {
    this.repoId = repoId;
    this.db = new Database(path, { readonly, create: !readonly, strict: true });
    this.db.exec("PRAGMA busy_timeout = 5000");
    if (!readonly) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS assignment (
          repo_id INTEGER NOT NULL,
          issue INTEGER NOT NULL,
          phase TEXT NOT NULL CHECK (phase IN ('claiming', 'starting', 'assigned')),
          thread_id TEXT,
          CHECK ((phase = 'assigned') = (thread_id IS NOT NULL)),
          PRIMARY KEY (repo_id, issue)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS claim_cleanup (
          repo_id INTEGER NOT NULL,
          issue INTEGER NOT NULL,
          PRIMARY KEY (repo_id, issue)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS approval_retry (
          repo_id INTEGER NOT NULL,
          event INTEGER NOT NULL,
          attempts INTEGER NOT NULL,
          PRIMARY KEY (repo_id, event)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS approval_handoff (
          repo_id INTEGER NOT NULL,
          event INTEGER NOT NULL,
          PRIMARY KEY (repo_id, event)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS approval_parking (
          repo_id INTEGER NOT NULL,
          event INTEGER NOT NULL,
          authorized INTEGER NOT NULL DEFAULT 0,
          applied INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (repo_id, event)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS launch_orphan (
          repo_id INTEGER NOT NULL,
          slot INTEGER NOT NULL,
          observed_at INTEGER NOT NULL,
          reported INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (repo_id, slot)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS approval_request (
          repo_id INTEGER NOT NULL,
          event INTEGER NOT NULL,
          issue INTEGER NOT NULL,
          PRIMARY KEY (repo_id, event)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS approval_manual_override (
          repo_id INTEGER NOT NULL,
          event INTEGER NOT NULL,
          removal_event INTEGER NOT NULL,
          actor_id INTEGER NOT NULL,
          recorded_at INTEGER NOT NULL,
          PRIMARY KEY (repo_id, event)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS intake (
          repo_id INTEGER NOT NULL,
          source_key TEXT NOT NULL,
          previous_issue INTEGER NOT NULL,
          PRIMARY KEY (repo_id, source_key, previous_issue)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS source_issue (
          repo_id INTEGER NOT NULL,
          source_key TEXT NOT NULL,
          issue INTEGER NOT NULL,
          PRIMARY KEY (repo_id, source_key, issue)
        ) STRICT;
      `);
    }
  }

  close(): void {
    this.db.close();
  }

  private hasTable(name: string): boolean {
    return (
      this.db
        .query<{ found: number }, [string]>(
          "SELECT 1 AS found FROM sqlite_schema WHERE type = 'table' AND name = ?",
        )
        .get(name) !== null
    );
  }

  // --- Assignments ---

  assignment(issue: number): Assignment | null {
    if (!this.hasTable("assignment")) return null;
    return this.db
      .query<Assignment, [number, number]>(
        "SELECT issue AS number, phase, thread_id AS threadId FROM assignment WHERE repo_id = ? AND issue = ?",
      )
      .get(this.repoId, issue);
  }

  approvalAssignmentsForIssue(issue: number): Assignment[] {
    if (!this.hasTable("assignment") || !this.hasTable("approval_request")) return [];
    return this.db
      .query<Assignment, [number, number]>(`
        SELECT assignment.issue AS number, assignment.phase, assignment.thread_id AS threadId
        FROM approval_request AS request
        JOIN assignment ON assignment.repo_id = request.repo_id AND assignment.issue = -request.event
        WHERE request.repo_id = ? AND request.issue = ?
      `)
      .all(this.repoId, issue);
  }

  pendingAssignments(): Assignment[] {
    if (!this.hasTable("assignment")) return [];
    return this.db
      .query<Assignment, [number]>(`
        SELECT issue AS number, phase, thread_id AS threadId FROM assignment
        WHERE repo_id = ? AND phase != 'assigned' ORDER BY issue
      `)
      .all(this.repoId);
  }

  reserveAssignment(issue: number): boolean {
    return (
      this.db
        .query(`
          INSERT INTO assignment (repo_id, issue, phase) VALUES (?, ?, 'claiming')
          ON CONFLICT DO NOTHING
        `)
        .run(this.repoId, issue).changes === 1
    );
  }

  reserveStart(issue: number): boolean {
    return (
      this.db
        .query(
          "UPDATE assignment SET phase = 'starting' WHERE repo_id = ? AND issue = ? AND phase = 'claiming'",
        )
        .run(this.repoId, issue).changes === 1
    );
  }

  hasWorkerBinding(issue: number, threadId: string): boolean {
    if (!this.hasTable("assignment")) return false;
    const bindings = this.db
      .query<{ repoId: number; issue: number }, [string]>(
        "SELECT repo_id AS repoId, issue FROM assignment WHERE thread_id = ?",
      )
      .all(threadId);
    const [binding] = bindings;
    if (binding === undefined) return false;
    if (bindings.length !== 1 || binding.repoId !== this.repoId || binding.issue !== issue) {
      throw PoolError.make({
        message: `T3 worker for issue ${issue} has a conflicting saved assignment`,
      });
    }
    return true;
  }

  recordThread(issue: number, threadId: string, approvalIssue?: number): void {
    this.db
      .transaction(() => {
        this.hasWorkerBinding(issue, threadId);
        if (issue < 0 && approvalIssue !== undefined) {
          this.saveApprovalRequest(-issue, approvalIssue);
        }
        this.db
          .query(`
            INSERT INTO assignment (repo_id, issue, phase, thread_id) VALUES (?, ?, 'assigned', ?)
            ON CONFLICT (repo_id, issue) DO UPDATE SET phase = 'assigned', thread_id = excluded.thread_id
            WHERE assignment.phase != 'assigned'
          `)
          .run(this.repoId, issue, threadId);
        if (this.assignment(issue)?.threadId !== threadId) {
          throw PoolError.make({ message: `Issue ${issue} has a different saved T3 worker` });
        }
      })
      .immediate();
  }

  // --- Claim cleanup ---

  pendingClaimCleanups(): Array<{ number: number }> {
    if (!this.hasTable("claim_cleanup")) return [];
    return this.db
      .query<{ number: number }, [number]>(
        "SELECT issue AS number FROM claim_cleanup WHERE repo_id = ? ORDER BY issue",
      )
      .all(this.repoId);
  }

  requireClaimCleanup(issue: number): void {
    this.db.query("INSERT OR IGNORE INTO claim_cleanup VALUES (?, ?)").run(this.repoId, issue);
  }

  finishClaimCleanup(issue: number): void {
    this.db
      .transaction(() => {
        this.db
          .query("DELETE FROM assignment WHERE repo_id = ? AND issue = ? AND phase = 'claiming'")
          .run(this.repoId, issue);
        this.db
          .query("DELETE FROM claim_cleanup WHERE repo_id = ? AND issue = ?")
          .run(this.repoId, issue);
      })
      .immediate();
  }

  // --- Approval workflow ---

  approvalRetriesExhausted(event: number, maxRetries = 2): boolean {
    if (!this.hasTable("approval_retry")) return false;
    const attempts =
      this.db
        .query<{ attempts: number }, [number, number]>(
          "SELECT attempts FROM approval_retry WHERE repo_id = ? AND event = ?",
        )
        .get(this.repoId, event)?.attempts ?? 0;
    return attempts >= maxRetries;
  }

  reserveApprovalRetry(event: number, maxRetries = 2): boolean {
    return (
      this.db
        .query(`
          INSERT INTO approval_retry VALUES (?, ?, 1)
          ON CONFLICT (repo_id, event) DO UPDATE SET attempts = attempts + 1
          WHERE attempts < ?
        `)
        .run(this.repoId, event, maxRetries).changes === 1
    );
  }

  hasHandoff(event: number): boolean {
    if (!this.hasTable("approval_handoff")) return false;
    return (
      this.db
        .query<{ found: number }, [number, number]>(
          "SELECT 1 AS found FROM approval_handoff WHERE repo_id = ? AND event = ?",
        )
        .get(this.repoId, event) !== null
    );
  }

  recordHandoff(event: number): void {
    this.db.query("INSERT OR IGNORE INTO approval_handoff VALUES (?, ?)").run(this.repoId, event);
  }

  requestParking(event: number): void {
    this.db
      .query("INSERT OR IGNORE INTO approval_parking (repo_id, event) VALUES (?, ?)")
      .run(this.repoId, event);
  }

  isParking(event: number): boolean {
    if (!this.hasTable("approval_parking")) return false;
    return (
      this.db
        .query("SELECT 1 FROM approval_parking WHERE repo_id = ? AND event = ?")
        .get(this.repoId, event) !== null
    );
  }

  pendingParking(): Array<{ number: number; event: number }> {
    if (!this.hasTable("approval_parking") || !this.hasTable("approval_request")) return [];
    return this.db
      .query<{ number: number; event: number }, [number]>(`
        SELECT request.issue AS number, parking.event AS event
        FROM approval_parking AS parking
        JOIN approval_request AS request USING (repo_id, event)
        WHERE parking.repo_id = ? AND parking.authorized = 0 AND parking.applied = 0
      `)
      .all(this.repoId);
  }

  finishParking(event: number): void {
    this.db
      .query("UPDATE approval_parking SET applied = 1 WHERE repo_id = ? AND event = ?")
      .run(this.repoId, event);
  }

  removePendingParking(event: number): void {
    this.db
      .query("DELETE FROM approval_parking WHERE repo_id = ? AND event = ? AND applied = 0")
      .run(this.repoId, event);
  }

  authorizeParking(event: number): boolean {
    return (
      this.db
        .query(
          "UPDATE approval_parking SET authorized = 1 WHERE repo_id = ? AND event = ? AND applied = 1",
        )
        .run(this.repoId, event).changes === 1
    );
  }

  tracksApproval(issue: number): boolean {
    if (!this.hasTable("approval_request")) return false;
    return (
      this.db
        .query("SELECT 1 FROM approval_request WHERE repo_id = ? AND issue = ? LIMIT 1")
        .get(this.repoId, issue) !== null
    );
  }

  isAuthorized(event: number): boolean {
    return (
      this.hasHandoff(event) ||
      (this.hasTable("approval_parking") &&
        this.db
          .query("SELECT 1 FROM approval_parking WHERE repo_id = ? AND event = ? AND authorized = 1")
          .get(this.repoId, event) !== null) ||
      this.hasManualOverride(event)
    );
  }

  hasManualOverride(event: number): boolean {
    if (!this.hasTable("approval_manual_override")) return false;
    return (
      this.db
        .query("SELECT 1 FROM approval_manual_override WHERE repo_id = ? AND event = ?")
        .get(this.repoId, event) !== null
    );
  }

  manualOverride(event: number): ManualOverride | null {
    if (!this.hasTable("approval_manual_override")) return null;
    return this.db
      .query<ManualOverride, [number, number]>(`
        SELECT event, removal_event AS removalEvent, actor_id AS actorId, recorded_at AS recordedAt
        FROM approval_manual_override WHERE repo_id = ? AND event = ?
      `)
      .get(this.repoId, event);
  }

  /**
   * Record that a trusted human removed the approval label for `event` on
   * `issue` in the GitHub UI. In one transaction this also saves the request,
   * and retires the parking rows and approval slots (`-event`) of that request
   * and every older request on the issue, so no superseded approval worker
   * still counts as an owner. Callers cancel those threads first, while their
   * assignment rows still name them.
   */
  recordManualOverride(
    override: Omit<ManualOverride, "recordedAt">,
    issue: number,
    now: number,
  ): void {
    this.db
      .transaction(() => {
        this.saveApprovalRequest(override.event, issue);
        this.db
          .query("INSERT OR IGNORE INTO approval_manual_override VALUES (?, ?, ?, ?, ?)")
          .run(this.repoId, override.event, override.removalEvent, override.actorId, now);
        this.db
          .query(`
            DELETE FROM approval_parking WHERE repo_id = ? AND event IN (
              SELECT event FROM approval_request WHERE repo_id = ? AND issue = ? AND event <= ?
            )
          `)
          .run(this.repoId, this.repoId, issue, override.event);
        this.db
          .query(`
            DELETE FROM assignment WHERE repo_id = ? AND issue IN (
              SELECT -event FROM approval_request WHERE repo_id = ? AND issue = ? AND event <= ?
            )
          `)
          .run(this.repoId, this.repoId, issue, override.event);
      })
      .immediate();
  }

  saveApprovalRequest(event: number, issue: number): void {
    this.db
      .query("INSERT OR IGNORE INTO approval_request VALUES (?, ?, ?)")
      .run(this.repoId, event, issue);
  }

  replaceSupersededClaimingApproval(event: number, issue: number): void {
    this.db.transaction(() => {
      const { changes } = this.db
        .query(`
          DELETE FROM assignment
          WHERE repo_id = ? AND phase = 'claiming' AND issue IN (
            SELECT -event FROM approval_request WHERE repo_id = ? AND issue = ? AND event != ?
          )
        `)
        .run(this.repoId, this.repoId, issue, event);
      this.saveApprovalRequest(event, issue);
      if (changes > 0) this.reserveAssignment(-event);
    }).immediate();
  }

  approvalIssue(event: number): number | undefined {
    if (!this.hasTable("approval_request")) return undefined;
    return this.db
      .query<{ issue: number }, [number, number]>(
        "SELECT issue FROM approval_request WHERE repo_id = ? AND event = ?",
      )
      .get(this.repoId, event)?.issue;
  }

  // --- Launch orphans ---

  observeOrphan(slot: number, now: number): void {
    this.db
      .query("INSERT OR IGNORE INTO launch_orphan (repo_id, slot, observed_at) VALUES (?, ?, ?)")
      .run(this.repoId, slot, now);
  }

  orphan(slot: number): OrphanObservation | null {
    if (!this.hasTable("launch_orphan")) return null;
    return this.db
      .query<OrphanObservation, [number, number]>(
        "SELECT observed_at AS observedAt, reported FROM launch_orphan WHERE repo_id = ? AND slot = ?",
      )
      .get(this.repoId, slot);
  }

  reportOrphan(slot: number): void {
    this.db
      .query("UPDATE launch_orphan SET reported = 1 WHERE repo_id = ? AND slot = ?")
      .run(this.repoId, slot);
  }

  // --- Signal intake & deduplication ---

  sourceGroups(): Map<string, Set<number>> {
    const sources = new Map<string, Set<number>>();
    if (!this.hasTable("source_issue")) return sources;
    const rows = this.db
      .query<{ sourceKey: string; issue: number }, [number]>(
        "SELECT source_key AS sourceKey, issue FROM source_issue WHERE repo_id = ?",
      )
      .all(this.repoId);
    for (const { sourceKey, issue } of rows) {
      let members = sources.get(sourceKey);
      if (members === undefined) {
        members = new Set();
        sources.set(sourceKey, members);
      }
      members.add(issue);
    }
    return sources;
  }

  linkIssue(sourceKey: string, issue: number): void {
    this.db
      .query("INSERT OR IGNORE INTO source_issue VALUES (?, ?, ?)")
      .run(this.repoId, sourceKey, issue);
  }

  reserveIntake(sourceKey: string, previousIssue: number): boolean {
    return (
      this.db
        .query("INSERT OR IGNORE INTO intake VALUES (?, ?, ?)")
        .run(this.repoId, sourceKey, previousIssue).changes === 1
    );
  }

  // --- Status inspection ---

  status(): StoreStatus {
    const assignments = this.hasTable("assignment")
      ? this.db
          .query<Assignment, [number]>(
            "SELECT issue AS number, phase, thread_id AS threadId FROM assignment WHERE repo_id = ? ORDER BY issue",
          )
          .all(this.repoId)
      : [];
    const pendingCleanups = this.pendingClaimCleanups();
    const parkedApprovals =
      this.hasTable("approval_parking") && this.hasTable("approval_request")
        ? this.db
            .query<
              { event: number; issue: number; authorized: number; applied: number },
              [number]
            >(`
              SELECT parking.event AS event, request.issue AS issue,
                     parking.authorized AS authorized, parking.applied AS applied
              FROM approval_parking AS parking
              JOIN approval_request AS request USING (repo_id, event)
              WHERE parking.repo_id = ?
              ORDER BY parking.event
            `)
            .all(this.repoId)
            .map((row) => ({
              event: row.event,
              issue: row.issue,
              authorized: row.authorized === 1,
              applied: row.applied === 1,
            }))
        : [];
    const orphans = this.hasTable("launch_orphan")
      ? this.db
          .query<{ slot: number; observedAt: number; reported: number }, [number]>(
            "SELECT slot, observed_at AS observedAt, reported FROM launch_orphan WHERE repo_id = ? ORDER BY slot",
          )
          .all(this.repoId)
          .map((row) => ({
            slot: row.slot,
            observedAt: row.observedAt,
            reported: row.reported === 1,
          }))
      : [];
    const manualOverrides = this.hasTable("approval_manual_override")
      ? this.db
          .query<ManualOverride & { issue: number | null }, [number]>(`
            SELECT override.event AS event, override.removal_event AS removalEvent,
                   override.actor_id AS actorId, override.recorded_at AS recordedAt,
                   request.issue AS issue
            FROM approval_manual_override AS override
            LEFT JOIN approval_request AS request USING (repo_id, event)
            WHERE override.repo_id = ?
            ORDER BY override.event
          `)
          .all(this.repoId)
      : [];
    return { assignments, pendingCleanups, parkedApprovals, orphans, manualOverrides };
  }
}
