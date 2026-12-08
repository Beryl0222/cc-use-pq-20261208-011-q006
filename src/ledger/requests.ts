import { mkdir, open, readFile, truncate } from "node:fs/promises";
import { join } from "node:path";
import type { Evidence, Reference } from "../register/intake.js";
import { isId, isStage } from "../register/registry.js";
import type { Registry, Stage } from "../register/registry.js";
import { RequestError } from "./contracts.js";
import type { Manifest, RequestClosure } from "./contracts.js";
import type { Documents } from "./documents.js";
import { syncDirectory } from "./documents.js";

export interface SupplementRequest {
  id: string;
  shift: string;
  component: string;
  stage: Stage;
  ticket?: string;
  note?: string;
  actor?: string;
}

export interface RequestVersion {
  evidence: Evidence;
  originals: Reference[];
}

export type RequestStatus = "open" | "closed" | "withdrawn";

export interface SupplementRequestView extends SupplementRequest {
  status: RequestStatus;
  /** Every admitted supplement found in the archive for this request. */
  received: RequestVersion[];
  /** The deterministic item that settled the request, or null while open. */
  response: RequestVersion | null;
  /** Further supplements that need review; never silently merged. */
  conflicts: RequestVersion[];
}

interface RequestState {
  request: SupplementRequest;
  status: "open" | "closed" | "withdrawn";
}

type JournalEvent =
  | { kind: "open"; request: SupplementRequest }
  | { kind: "closed"; request: string; evidenceId: string }
  | { kind: "withdrawn"; request: string };

function missing(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    (error as NodeJS.ErrnoException).code === "ENOENT";
}

function requestFromInput(input: unknown, registry: Registry, id: string): SupplementRequest {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new RequestError(400, "request_fields", "补证申请应为对象");
  }
  const row = input as Record<string, unknown>;
  const allowed = ["id", "shift", "component", "stage", "ticket", "note", "actor"];
  for (const key of Object.keys(row)) {
    if (!allowed.includes(key)) {
      throw new RequestError(400, "request_fields", "补证申请包含未识别字段");
    }
  }
  const { shift, component, stage, ticket, note, actor } = row;
  if (!isId(shift) || !isId(component) || typeof stage !== "string" || !isStage(stage)) {
    throw new RequestError(400, "request_scope", "补证申请的交班、构件或工序无效");
  }
  const registered = registry.shift(shift);
  if (!registered) throw new RequestError(404, "shift_missing", "交班范围未登记");
  if (!registered.components.includes(component)) {
    throw new RequestError(400, "request_component", "构件不属于该交班范围");
  }
  if (ticket !== undefined) {
    if (!isId(ticket)) throw new RequestError(400, "request_ticket", "作业票编号无效");
    const registration = registry.registration(shift, ticket);
    if (!registration || registration.component !== component) {
      throw new RequestError(400, "request_ticket", "作业票与申请构件不符");
    }
  }
  if (note !== undefined && (typeof note !== "string" || note.length > 4096)) {
    throw new RequestError(400, "request_note", "申请附注无效");
  }
  if (actor !== undefined && !isId(actor)) {
    throw new RequestError(400, "request_actor", "申请人编号无效");
  }
  return {
    id,
    shift,
    component,
    stage,
    ...(ticket !== undefined ? { ticket } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(actor !== undefined ? { actor } : {}),
  };
}

/**
 * Only admitted evidence can answer a request: intake admission already
 * checked that the row is a registered ticket of this shift, inside the shift
 * window, from a source allowed for this area and stage, with the stage role
 * and an actor holding a permit for that area and moment.
 */
function matchesRequest(evidence: Evidence, request: SupplementRequest): boolean {
  return evidence.shift === request.shift &&
    evidence.component === request.component &&
    evidence.stage === request.stage &&
    (request.ticket === undefined || evidence.ticket === request.ticket);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function referenceKey(reference: Reference): string {
  return `${reference.source}\u0000${reference.digest}\u0000${reference.index}` +
    `\u0000${reference.span.start}\u0000${reference.span.end}`;
}

function compareOriginal(left: Reference, right: Reference): number {
  return compareText(referenceKey(left), referenceKey(right));
}

/** Order-independent identity of one logical evidence value. */
function versionKey(version: RequestVersion): string {
  return JSON.stringify(version.evidence);
}

/** Earliest observation first; ties broken by evidence id so arrival order never matters. */
function compareVersion(left: RequestVersion, right: RequestVersion): number {
  return compareText(left.evidence.observedAt, right.evidence.observedAt) ||
    compareText(left.evidence.id, right.evidence.id) ||
    compareText(versionKey(left), versionKey(right));
}

function addVersion(
  versions: Map<string, RequestVersion>,
  evidence: Evidence,
  reference: Reference,
): void {
  const key = versionKey({ evidence, originals: [] });
  const existing = versions.get(key);
  if (existing) existing.originals.push(reference);
  else versions.set(key, { evidence, originals: [reference] });
}

function finishVersions(versions: Map<string, RequestVersion>): RequestVersion[] {
  const result = [...versions.values()];
  for (const version of result) version.originals.sort(compareOriginal);
  return result.sort(compareVersion);
}

/**
 * Durable directed supplement requests.
 *
 * The journal holds every open/closed/withdrawn transition. Closing is
 * restricted to admitted evidence, so ordinary items stay queryable without
 * settling anything, while evidence from another shift, or evidence that
 * failed the source, role or permit checks, cannot close a request either.
 * A request is settled at most once. The answer shown to a reader is derived
 * from the archive (earliest admitted observation, ties by evidence id), so
 * it is the same no matter which supplement arrived first.
 */
export class RequestBook {
  private readonly directory: string;
  private readonly journal: string;
  private readonly states = new Map<string, RequestState>();
  private gate: Promise<void> = Promise.resolve();
  private initialised = false;

  constructor(
    root: string,
    private readonly documents: Documents,
    private readonly registry: Registry,
  ) {
    this.directory = join(root, "requests");
    this.journal = join(this.directory, "journal.ndjson");
  }

  async open(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    await syncDirectory(this.directory);
    let raw: Buffer;
    try {
      raw = await readFile(this.journal);
    } catch (error) {
      if (!missing(error)) throw error;
      raw = Buffer.alloc(0);
    }
    // A crash can leave a half-written trailing line. It was never acknowledged,
    // so drop it (and truncate so later appends stay line-aligned).
    const complete = raw.lastIndexOf(0x0a) + 1;
    if (complete !== raw.length) await truncate(this.journal, complete);
    const text = raw.subarray(0, complete).toString("utf8");
    for (const line of text.split("\n")) {
      if (line) this.load(this.parseLine(line));
    }
    this.initialised = true;
  }

  /** Reads the archive and settles any open request that an archived item answers. */
  async reconcile(): Promise<void> {
    this.ensureOpen();
    const open = [...this.states.values()].filter(state => state.status === "open");
    for (const state of open) await this.settleMatched(state.request.id);
  }

  async create(input: unknown): Promise<SupplementRequestView> {
    this.ensureOpen();
    let id!: string;
    await this.withLock(async () => {
      const row = typeof input === "object" && input !== null && !Array.isArray(input)
        ? input as Record<string, unknown> : {};
      const requested = row.id;
      if (requested !== undefined) {
        if (!isId(requested)) throw new RequestError(400, "request_id", "补证申请编号无效");
        if (this.states.has(requested)) {
          throw new RequestError(409, "request_exists", "补证申请编号已存在");
        }
        id = requested;
      } else {
        id = this.nextId();
      }
      const request = requestFromInput(input, this.registry, id);
      await this.append({ kind: "open", request });
      const state: RequestState = { request, status: "open" };
      this.states.set(id, state);
      // An item already in the archive may already answer the request; it
      // settles now so a reader never depends on when the request was filed.
      await this.settleLocked(state);
    });
    return this.view(id);
  }

  async withdraw(id: string): Promise<SupplementRequestView> {
    this.ensureOpen();
    await this.withLock(async () => {
      const state = this.states.get(id);
      if (!state) throw new RequestError(404, "request_missing", "补证申请不存在");
      if (state.status === "closed") {
        throw new RequestError(409, "request_closed", "申请已结清，不能撤回");
      }
      if (state.status === "withdrawn") return;
      await this.append({ kind: "withdrawn", request: id });
      state.status = "withdrawn";
    });
    return this.view(id);
  }

  async view(id: string): Promise<SupplementRequestView> {
    this.ensureOpen();
    return this.withLock(async () => {
      const state = this.states.get(id);
      if (!state) throw new RequestError(404, "request_missing", "补证申请不存在");
      // Holding the lock keeps two concurrent readers from settling or
      // describing the same request in different orders.
      if (state.status === "open") await this.settleLocked(state);
      return this.describe(state);
    });
  }

  async list(shift?: string): Promise<SupplementRequestView[]> {
    this.ensureOpen();
    const states = [...this.states.values()]
      .filter(state => shift === undefined || state.request.shift === shift)
      .sort((left, right) => compareText(left.request.id, right.request.id));
    const views: SupplementRequestView[] = [];
    for (const state of states) views.push(await this.view(state.request.id));
    return views;
  }

  /**
   * Settles every still-open request that the newly published document answers.
   * Callers pass an indexed manifest: a quarantined upload keeps its partially
   * scanned rows only for investigation and never settles anything. A request
   * records at most one closure even if several supplement rows, several
   * chunks of one upload, or several concurrent uploads match it.
   */
  async settle(manifest: Manifest): Promise<RequestClosure[]> {
    this.ensureOpen();
    if (manifest.status !== "indexed") return [];
    const open = [...this.states.values()].filter(state => state.status === "open");
    if (open.length === 0) return [];
    const candidates = new Set<string>();
    for await (const row of this.documents.rows(manifest)) {
      if (row.kind !== "admitted") continue;
      for (const state of open) {
        if (matchesRequest(row.evidence, state.request)) candidates.add(state.request.id);
      }
    }
    const closures: RequestClosure[] = [];
    for (const id of [...candidates].sort(compareText)) {
      const closure = await this.settleMatched(id);
      if (closure) closures.push(closure);
    }
    return closures;
  }

  private async settleMatched(id: string): Promise<RequestClosure | null> {
    return this.withLock(async () => {
      const state = this.states.get(id);
      return state ? this.settleLocked(state) : null;
    });
  }

  /** Caller holds the lock. Records at most one closure per request. */
  private async settleLocked(state: RequestState): Promise<RequestClosure | null> {
    if (state.status !== "open") return null;
    const versions = await this.collect(state.request);
    if (versions.length === 0) return null;
    const response = versions[0]!;
    await this.append({
      kind: "closed", request: state.request.id, evidenceId: response.evidence.id,
    });
    state.status = "closed";
    return {
      request: state.request.id,
      evidenceId: response.evidence.id,
      original: response.originals[0]!,
    };
  }

  /** Caller holds the lock. */
  private async describe(state: RequestState): Promise<SupplementRequestView> {
    const request = state.request;
    if (state.status !== "closed") {
      return {
        ...request,
        status: state.status,
        received: [],
        response: null,
        conflicts: [],
      };
    }
    // Derived from the whole archive instead of the triggering upload, so the
    // answer and its conflicts do not depend on arrival order.
    const versions = await this.collect(request);
    const response = versions[0] ?? null;
    const conflicts = response === null
      ? [] : versions.filter(version => versionKey(version) !== versionKey(response));
    return {
      ...request,
      status: "closed",
      received: versions,
      response,
      conflicts,
    };
  }

  private async collect(request: SupplementRequest): Promise<RequestVersion[]> {
    const versions = new Map<string, RequestVersion>();
    const catalog = await this.documents.list();
    for (const id of catalog) {
      const manifest = await this.documents.manifest(id);
      if (manifest.status !== "indexed") continue;
      for await (const row of this.documents.rows(id)) {
        if (row.kind !== "admitted" || !matchesRequest(row.evidence, request)) continue;
        addVersion(versions, row.evidence, {
          source: id.source, digest: id.digest, index: row.index, span: row.span,
        });
      }
    }
    return finishVersions(versions);
  }

  private nextId(): string {
    let sequence = 1;
    while (this.states.has(`R-${sequence}`)) sequence++;
    return `R-${sequence}`;
  }

  private ensureOpen(): void {
    if (!this.initialised) throw new Error("补证申请档案尚未打开");
  }

  private parseLine(line: string): JournalEvent {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error("补证申请日志损坏");
    }
    if (typeof event !== "object" || event === null || Array.isArray(event)) {
      throw new Error("补证申请日志损坏");
    }
    const row = event as Record<string, unknown>;
    if (row.kind === "open") {
      const request = row.request;
      if (typeof request !== "object" || request === null || Array.isArray(request) ||
          !isId((request as Record<string, unknown>).id)) {
        throw new Error("补证申请日志损坏");
      }
      return {
        kind: "open",
        request: requestFromInput(request, this.registry,
          (request as Record<string, unknown>).id as string),
      };
    }
    if (row.kind === "closed" && isId(row.request) && isId(row.evidenceId)) {
      return { kind: "closed", request: row.request, evidenceId: row.evidenceId };
    }
    if (row.kind === "withdrawn" && isId(row.request)) {
      return { kind: "withdrawn", request: row.request };
    }
    throw new Error("补证申请日志损坏");
  }

  private load(event: JournalEvent): void {
    if (event.kind === "open") {
      // Old segments replayed after a later segment may repeat an opening that
      // is already known; that must not reset a settled or withdrawn request.
      const existing = this.states.get(event.request.id);
      if (!existing) {
        this.states.set(event.request.id, { request: event.request, status: "open" });
      } else if (JSON.stringify(existing.request) !== JSON.stringify(event.request)) {
        throw new Error("补证申请日志同一编号内容不一致");
      }
      return;
    }
    const state = this.states.get(event.request);
    if (!state) throw new Error("补证申请日志引用未知申请");
    // A replayed old segment must not move an already finished request again.
    if (state.status !== "open") return;
    state.status = event.kind === "closed" ? "closed" : "withdrawn";
  }

  private async append(event: JournalEvent): Promise<void> {
    const handle = await open(this.journal, "a", 0o600);
    try {
      const bytes = Buffer.from(JSON.stringify(event) + "\n");
      let written = 0;
      while (written < bytes.length) {
        const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, null);
        if (!bytesWritten) throw new Error("写入补证申请日志失败");
        written += bytesWritten;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(this.directory);
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    const predecessor = this.gate;
    let release!: () => void;
    this.gate = new Promise<void>(resolve => { release = resolve; });
    await predecessor;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}
