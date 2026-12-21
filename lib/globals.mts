import type { WorkflowNode } from "./types.mts";

export interface Item {
  json: any;
  binary?: any;
}

export interface Fixture {
  input?: unknown[];
  nodes?: Record<string, unknown[]>;
  params?: Record<string, unknown>;
  env?: Record<string, string | undefined>;
  vars?: Record<string, string>;
  secrets?: Record<string, unknown>;
  workflow?: unknown;
  execution?: unknown;
  prevNode?: unknown;
  staticData?: { global?: unknown; node?: unknown };
}

/**
 * The two staticData slices a node can see. Workflow JSON stores them as
 * `{ global: …, "node:<node name>": … }` (n8n's own key scheme); a fixture's
 * `staticData.global` / `staticData.node` replaces the matching slice whole.
 * The returned objects are mutable during the run — like in n8n — but `run`
 * never persists them (offline by design).
 */
function staticDataSlices(raw: unknown, nodeName: string | undefined, fixture: Fixture): { global: Record<string, unknown>; node: Record<string, unknown> } {
  let parsed = raw;
  if (typeof parsed === "string") {
    // the API may deliver staticData in its DB-serialized string form
    try {
      parsed = JSON.parse(parsed);
    } catch {
      parsed = undefined;
    }
  }
  const seed = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  const slice = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
  return {
    global: slice(fixture.staticData?.global ?? seed.global),
    node: slice(fixture.staticData?.node ?? (nodeName === undefined ? undefined : seed[`node:${nodeName}`])),
  };
}

function asItem(value: unknown): Item {
  if (value && typeof value === "object" && "json" in value) return value as Item;
  return { json: value ?? {} };
}

function branchSignpost(call: string, requested: number, pinnedOutputs: number): never {
  throw new Error(
    `${call} asks for output ${requested}, which this fixture does not pin — it supplies ${pinnedOutputs} output(s). ` +
      `Pin that branch by giving the node one items array PER OUTPUT: "nodes": { "Name": [[…output 0…], […output 1…]] } (an empty array is a valid output). ` +
      `Or run it for real with \`n8n-decanter test\`.`,
  );
}

function asOutputs(value: unknown[] | undefined): Item[][] {
  if (value === undefined) return [[]];
  if (value.length > 0 && value.every((v) => Array.isArray(v))) return (value as unknown[][]).map((out) => out.map(asItem));
  return [value.map(asItem)];
}

function makeNodeRef(outputs: Item[][], label = "$('Node')") {
  const list = outputs[0] ?? [];
  const branch = (branchIndex: number | undefined, method: string): Item[] => {
    const i = branchIndex ?? 0;
    const out = outputs[i];
    if (out === undefined) branchSignpost(`${label}.${method}(${i})`, i, outputs.length);
    return out;
  };
  return {
    all: (branchIndex?: number) => branch(branchIndex, "all"),
    first: (branchIndex?: number) => branch(branchIndex, "first")[0],
    last: (branchIndex?: number) => {
      const out = branch(branchIndex, "last");
      return out[out.length - 1];
    },
    item: list[0],
    itemMatching: (i: number) => list[i],
    params: {},
    context: {},
    isExecuted: true,
  };
}

function signpost(name: string, why: string, fixtureField?: string): never {
  const pin = fixtureField ? `, or pin \`${fixtureField}\` in the fixture` : "";
  throw new Error(`${name} is not emulated in \`run\` — ${why}. Run against the real instance with \`n8n-decanter test\`${pin}.`);
}

const signpostFn = (name: string, why: string, fixtureField?: string) => (): never => signpost(name, why, fixtureField);

/**
 * Keys that serializers/inspectors probe (JSON.stringify's `toJSON`, thenable
 * detection's `then`, and every well-known symbol like `Symbol.toStringTag`) —
 * an emulated Proxy must return `undefined` for these rather than treat them as
 * a real access, so `JSON.stringify`/`console.log` of the proxy don't throw.
 */
const isProbeKey = (prop: string | symbol): boolean => typeof prop !== "string" || prop === "toJSON" || prop === "then";

function signpostValue(name: string, why: string, fixtureField: string): Record<string, never> {
  return new Proxy({} as Record<string, never>, {
    get: (_t, prop) => (isProbeKey(prop) ? undefined : signpost(name, why, fixtureField)),
  });
}

export interface GlobalsContext {
  node?: WorkflowNode | null;
  staticData?: unknown;
  env?: Record<string, string | undefined>;
  console?: unknown;
}

export async function buildGlobals(fixture: Fixture, context: GlobalsContext = {}) {
  const node = context.node ?? null;
  const staticData = staticDataSlices(context.staticData, node?.name, fixture);
  const inputs = asOutputs(fixture.input ?? [{ json: {} }]);
  const input = inputs[0];
  const nodes: Record<string, ReturnType<typeof makeNodeRef>> = {};
  for (const [name, items] of Object.entries(fixture.nodes ?? {})) {
    nodes[name] = makeNodeRef(asOutputs(items), `$(${JSON.stringify(name)})`);
  }
  const $inputRef = makeNodeRef(inputs, "$input");
  const $input = {
    all: $inputRef.all,
    first: $inputRef.first,
    last: $inputRef.last,
    item: input[0],
    params: fixture.params ?? {},
  };
  const nodeRef = (name: string) => {
    if (!nodes[name]) {
      throw new Error(`node "${name}" has no fixture data — add it under "nodes" in the fixture JSON`);
    }
    return nodes[name];
  };
  const $node = new Proxy({} as Record<string, ReturnType<typeof makeNodeRef>>, {
    get: (_t, prop) => (isProbeKey(prop) ? undefined : nodeRef(prop as string)),
  });
  const $items = (name?: string, outputIndex?: number, _runIndex?: number) =>
    name === undefined ? $input.all(outputIndex) : nodeRef(name).all(outputIndex);

  const { DateTime, Duration, Interval } = await import("luxon");
  const { search: jmespathSearch } = await import("jmespath");
  const $jmespath = (data: unknown, expression: string) => {
    if (typeof data !== "object" || typeof expression !== "string") {
      throw new Error("expected two arguments (Object, string) for this function");
    }
    return jmespathSearch(data, expression);
  };

  return {
    $input,
    $: nodeRef,
    $json: input[0]?.json ?? {},
    $binary: input[0]?.binary ?? {},
    $node,
    $items,
    $env: fixture.env ?? (context.env ? { ...context.env } : {}),
    $vars: fixture.vars ?? signpostValue("$vars", "n8n workflow variables live on the running instance", "vars"),
    $secrets: fixture.secrets ?? signpostValue("$secrets", "external secrets live on the running instance", "secrets"),
    $itemIndex: 0,
    $runIndex: 0,
    $now: DateTime.now(),
    $today: DateTime.now().startOf("day"),
    DateTime,
    Duration,
    Interval,
    $workflow: fixture.workflow ?? { id: "local", name: "local", active: false },
    $getWorkflowStaticData: (type: string) => {
      if (type !== "global" && type !== "node") {
        throw new Error(`$getWorkflowStaticData: type must be "global" or "node", got ${JSON.stringify(type)}`);
      }
      return staticData[type];
    },
    $execution: fixture.execution ?? { id: "local", mode: "test" },
    $prevNode: fixture.prevNode ?? { name: "", outputIndex: 0, runIndex: 0 },
    $nodeId: node?.id ?? "local",
    $nodeVersion: (node?.typeVersion as number | undefined) ?? 1,
    $webhookId: node?.webhookId as string | undefined,
    $jmespath,
    $jmesPath: $jmespath,
    $evaluateExpression: signpostFn("$evaluateExpression", "it needs n8n's expression engine"),
    console: context.console,
  };
}

const ReflectApply = Reflect.apply;
const ReflectConstruct = Reflect.construct;
const ReflectDefineProperty = Reflect.defineProperty;
const ObjectKeys = Object.keys;
const ArrayIsArray = Array.isArray;
const JSONStringify = JSON.stringify;
const StringCtor = String;
const ErrorCtor = Error;
const StringEndsWith = String.prototype.endsWith;
const StringSlice = String.prototype.slice;
// biome-ignore lint/complexity/useArrowFunction: need a function-expression handle to reach the AsyncFunction constructor.
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

const isObjectLikeG = (v: unknown): v is Record<string, unknown> => v !== null && (typeof v === "object" || typeof v === "function");

function readProp(obj: unknown, key: PropertyKey): unknown {
  if (!isObjectLikeG(obj)) return undefined;
  try {
    return (obj as Record<PropertyKey, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function referenceErrorIdent(err: unknown): string | undefined {
  if (readProp(err, "name") !== "ReferenceError") return undefined;
  const message = readProp(err, "message");
  if (typeof message !== "string") return undefined;
  const suffix = " is not defined";
  if (!ReflectApply(StringEndsWith, message, [suffix])) return undefined;
  return ReflectApply(StringSlice, message, [0, message.length - suffix.length]) as string;
}

const COMMONJS_NAMES = ["require", "module", "exports", "__dirname", "__filename"];

export function commonJsHint(ident: string): string | undefined {
  for (let i = 0; i < COMMONJS_NAMES.length; i++) {
    if (ident === COMMONJS_NAMES[i]) {
      return `\`${ident}\` is not available in \`node run\` — node files are ES modules: use a top-level \`import\` (npm packages need \`bundleDependencies\` in decanter.config.json).`;
    }
  }
  return undefined;
}

const ITEM_INDICES: unique symbol = Symbol("decanter.itemIndices");

export function serializeRaw(raw: unknown): string {
  try {
    return ReflectApply(JSONStringify, undefined, [raw, null, 2]) as string;
  } catch (err) {
    throw itemBoundaryError(raw, err);
  }
}

function itemBoundaryError(raw: unknown, err: unknown): unknown {
  if (ArrayIsArray(raw)) {
    const indices = readProp(raw, ITEM_INDICES) as number[] | undefined;
    for (let i = 0; i < (raw as unknown[]).length; i++) {
      try {
        ReflectApply(JSONStringify, undefined, [(raw as unknown[])[i]]);
      } catch (e) {
        const idx = indices ? indices[i] : i;
        const msg = isObjectLikeG(e) ? StringCtor(readProp(e, "message")) : StringCtor(e);
        return new ErrorCtor(`item ${idx}: ${msg}`);
      }
    }
    return err;
  }
  const msg = isObjectLikeG(err) ? StringCtor(readProp(err, "message")) : StringCtor(err);
  return new ErrorCtor(`item 0: ${msg}`);
}

/**
 * Append without `Array.prototype.push` and without a `[[Set]]` — a body can
 * put a setter for an index on `Array.prototype`; a defined own property never
 * consults it.
 */
export function append(list: unknown[], value: unknown): void {
  ReflectDefineProperty(list, list.length, { __proto__: null, value, writable: true, enumerable: true, configurable: true } as PropertyDescriptor);
}

async function invoke(code: string, globals: Record<string, unknown>): Promise<unknown> {
  const names = ObjectKeys(globals);
  const params: unknown[] = [];
  const values: unknown[] = [];
  for (let i = 0; i < names.length; i++) {
    append(params, names[i]);
    append(values, globals[names[i]]);
  }
  append(params, code);
  const fn = ReflectConstruct(AsyncFunction, params) as (...args: unknown[]) => Promise<unknown>;
  return await ReflectApply(fn, undefined, values);
}

export async function executeBody(code: string, mode: string, globals: Awaited<ReturnType<typeof buildGlobals>>): Promise<unknown> {
  if (mode !== "runOnceForEachItem") return await invoke(code, globals);
  const input = globals.$input.all();
  const collected: unknown[] = [];
  const indices: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    const perItem = {
      ...globals,
      $json: item.json,
      $binary: item.binary ?? {},
      $itemIndex: i,
      $input: { ...globals.$input, item },
    };
    const ret = await invoke(code, perItem);
    if (ret !== undefined) {
      append(collected, ret);
      append(indices, i);
    }
  }
  ReflectDefineProperty(collected, ITEM_INDICES, { __proto__: null, value: indices, writable: false, enumerable: false, configurable: false } as PropertyDescriptor);
  return collected;
}
