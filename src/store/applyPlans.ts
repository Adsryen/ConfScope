// ApplyPlan 本地快照仓库：保存写入前 dry-run 计划，供预览、执行和审计复用。
//
// 存储分两层：
//   - 全量计划快照（最多最近 100 份）放在主数据文档 confscope-data.json 里，由 Go 原子写盘，
//     不受浏览器 localStorage 的 5MB/ origin 配额限制；进程内保留一份内存镜像供同步读取。
//   - localStorage 的 cs.applyPlans 只是体积预算内的「最近镜像」：既是热缓存，也是文档
//     损坏时的回退；写入它同时触发 appDataDoc 的 debounce 落盘。
import { parseApplyPlanSnapshot, type ApplyPlan } from "../lib/applyPlan";

const KEY = "cs.applyPlans";
const MAX_PLANS = 100;

/**
 * localStorage 镜像的体积预算（UTF-16 码元）。全量数据不在 localStorage 里，
 * 这里只限制镜像大小：2,000,000 码元 ≈ 4MB，给同 origin 的其它键留出余量。
 * 从最旧的开始丢，直到整段 JSON 放得下。
 */
export const APPLY_PLANS_SIZE_BUDGET = 2_000_000;

let memoryPlans: ApplyPlan[] | null = null;
// 最后一次与 localStorage 对齐的原始字符串：外部清空/改写缓存（清理缓存、测试）时
// 能立刻发现并重新从缓存读取，而不是拿内存里过期的计划。
let memoryRaw: string | null = null;

function currentStorage(): Storage | null {
  try {
    const g = globalThis as { localStorage?: Storage };
    return g.localStorage ?? null;
  } catch {
    return null;
  }
}

function createdAtTime(plan: ApplyPlan): number {
  const time = new Date(plan.createdAt).getTime();
  return Number.isFinite(time) ? time : 0;
}

function sortPlans(plans: ApplyPlan[]): ApplyPlan[] {
  return [...plans].sort((a, b) => createdAtTime(b) - createdAtTime(a));
}

function parsePlanList(value: unknown): ApplyPlan[] {
  if (!Array.isArray(value)) return [];
  return sortPlans(value.map(parseApplyPlanSnapshot).filter((plan): plan is ApplyPlan => plan !== null));
}

function parseRaw(raw: string | null): ApplyPlan[] {
  if (!raw) return [];
  try {
    return parsePlanList(JSON.parse(raw));
  } catch {
    return [];
  }
}

function capPlans(plans: ApplyPlan[]): ApplyPlan[] {
  return sortPlans(plans).slice(0, MAX_PLANS);
}

/** 给 localStorage 镜像用的序列化：按时间从新到旧装，放不下就停，保留一段连续的最新窗口。 */
function serializeMirror(sorted: ApplyPlan[]): string {
  const chunks = sorted.slice(0, MAX_PLANS).map((plan) => JSON.stringify(plan));
  const kept: string[] = [];
  let length = 2; // "[]"
  for (const chunk of chunks) {
    const add = chunk.length + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && length + add > APPLY_PLANS_SIZE_BUDGET) break;
    kept.push(chunk);
    length += add;
  }
  return `[${kept.join(",")}]`;
}

/** 读取当前全量计划（内存镜像）；缓存被外部清空/改写时以 localStorage 为准重建。 */
function readMemory(): ApplyPlan[] {
  const st = currentStorage();
  let raw: string | null = null;
  try {
    raw = st ? st.getItem(KEY) : null;
  } catch {
    raw = memoryRaw;
  }
  if (memoryPlans && memoryRaw === raw) return memoryPlans;
  memoryPlans = parseRaw(raw);
  memoryRaw = raw;
  return memoryPlans;
}

/** 内存与 localStorage 镜像一起更新；写 localStorage 会触发 appDataDoc 的落盘调度。 */
function persist(plans: ApplyPlan[]): ApplyPlan[] {
  const full = capPlans(plans);
  const raw = serializeMirror(full);
  const st = currentStorage();
  if (st) st.setItem(KEY, raw);
  memoryPlans = full;
  memoryRaw = st ? raw : null;
  return full;
}

/** 用主数据文档里的全量计划建立内存镜像，返回应当写进 localStorage 的镜像串。 */
export function seedApplyPlans(rawList: unknown[]): string {
  const full = capPlans(parsePlanList(rawList));
  const raw = serializeMirror(full);
  memoryPlans = full;
  memoryRaw = raw;
  return raw;
}

/** 用一批全量计划替换当前计划（备份恢复用；写镜像以触发落盘）。 */
export function replaceApplyPlans(rawList: unknown[]): void {
  persist(parsePlanList(rawList));
}

/**
 * 启动时「缓存比文件新」的分支：文件里的全量计划先入内存，再把上次没来得及落盘的
 * localStorage 镜像并进来（同 id 以缓存为准）。返回镜像串。
 */
export function mergeApplyPlansFromCache(): string {
  const st = currentStorage();
  const base = memoryPlans ?? [];
  let cached: ApplyPlan[] = [];
  try {
    cached = parseRaw(st ? st.getItem(KEY) : null);
  } catch {
    cached = [];
  }
  const byId = new Map<string, ApplyPlan>();
  base.forEach((plan) => byId.set(plan.id, plan));
  cached.forEach((plan) => byId.set(plan.id, plan));
  const merged = capPlans(Array.from(byId.values()));
  const raw = serializeMirror(merged);
  if (st) st.setItem(KEY, raw);
  memoryPlans = merged;
  memoryRaw = st ? raw : null;
  return raw;
}

export function loadApplyPlans(): ApplyPlan[] {
  return readMemory();
}

export function saveApplyPlan(plan: ApplyPlan): ApplyPlan {
  const next = [plan, ...readMemory().filter((item) => item.id !== plan.id)];
  persist(next);
  return plan;
}

export function getApplyPlan(id: string): ApplyPlan | null {
  return readMemory().find((plan) => plan.id === id) ?? null;
}

/**
 * 本机还在不在这些计划的快照（轮72A R7）。
 *
 * 操作历史要按记录判断「能不能按备份快照回退」，逐行调 getApplyPlan() 会在渲染期把
 * 同一份数据解析上百遍（口径见 tests/ux/renderTimeStorageReads.test.ts）。
 * 这里一次读全量、只回 id，调用方挂到状态里复用。
 */
export function listApplyPlanIds(): string[] {
  return readMemory().map((plan) => plan.id);
}

export function deleteApplyPlan(id: string): void {
  persist(readMemory().filter((plan) => plan.id !== id));
}

export function clearApplyPlans(): void {
  persist([]);
}