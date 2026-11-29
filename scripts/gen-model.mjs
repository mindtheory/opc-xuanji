#!/usr/bin/env node
/**
 * gen-model.mjs —— 从 spec 反向抽取 matrix-driven-dev 的 model.yaml（B0，派生视图，禁手改）。
 * L1 档位：requirements / usecases / entities / modules 必填；permissions 与 roles 本档位不要求（留空）。
 */
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import YAML from "yaml";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SPEC = path.join(ROOT, "spec");
const RTM = path.join(ROOT, "docs", "OPC-RTM-001-需求追踪矩阵.md");
const OUT = path.join(ROOT, "model.yaml");

const pkg = (await readdir(SPEC, { withFileTypes: true })).find((e) => e.isDirectory() && !e.name.startsWith("."));
const dir = path.join(SPEC, pkg.name);
const E = YAML.parse(await readFile(path.join(dir, "entities.yaml"), "utf8"));
const U = YAML.parse(await readFile(path.join(dir, "usecases.yaml"), "utf8"));
const M = YAML.parse(await readFile(path.join(dir, "modules.yaml"), "utf8"));

let rtmMap = new Map();
try {
  const txt = await readFile(RTM, "utf8");
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/(REQ-[A-Za-z0-9]+-\d{3})\s*[|｜]\s*([^|｜]+)/);
    if (m) rtmMap.set(m[1], m[2].trim());
  }
} catch { /* 无 RTM 时只从用例取需求 */ }

const ucReqs = new Set((U.usecases || []).map((u) => u.requirement).filter(Boolean));
const reqIds = [...new Set([...rtmMap.keys(), ...ucReqs])].filter((r) => !/-NFR-/i.test(r)).sort();

const lines = [];
lines.push("# 由 scripts/gen-model.mjs 从 spec 反向抽取生成；禁手改（派生视图）。改实体/用例请改 spec 生成器后重跑 `npm run gen:model`。");
lines.push(`meta:\n  package: ${JSON.stringify(E.package || pkg.name)}\n  generatedFrom: spec/${pkg.name}/ (B0 反向抽取)\n  stack: ["TypeScript", "Node", "PostgreSQL", "pgvector"]`);
lines.push("modules:");
for (const m of M.modules || []) lines.push(`  - name: ${m.name}\n    package: ${JSON.stringify(m.package || "")}\n    writeDomains: ${JSON.stringify(m.writeDomains || [])}`);
lines.push("entities:");
for (const e of E.entities || []) lines.push(`  - id: ${e.name}\n    module: ${e.module || ""}\n    table: ${e.table}\n    aggregateRoot: false\n    orm: drizzle`);
lines.push("requirements:");
for (const r of reqIds) lines.push(`  - id: ${r}\n    summary: ${JSON.stringify(rtmMap.get(r) || "(见 RTM)")}\n    acceptance: "NOT_RUN"`);
lines.push("usecases:");
for (const u of U.usecases || []) {
  const reqs = [...new Set([u.requirement, ...(Array.isArray(u.requirements) ? u.requirements : [])].filter(Boolean))];
  for (const r of (reqs.length ? reqs : [""])) {
    lines.push(`  - id: ${u.id}\n    req: ${r}\n    entity: ${JSON.stringify(u.entities || [])}\n    api: ${JSON.stringify(u.api || [])}\n    tests: ${JSON.stringify(u.tests || [])}`);
  }
}
lines.push("permissions: []   # L1 档位不要求权限码；启用 C 模式前补齐");
lines.push("roles: []         # L1 档位不要求角色授权");
const text = lines.join("\n") + "\n";
await (await import("node:fs/promises")).writeFile(OUT, text, "utf8");
console.log(`已生成 ${path.relative(ROOT, OUT)}：${reqIds.length} 需求 / ${(U.usecases || []).length} 用例 / ${(E.entities || []).length} 实体 / ${(M.modules || []).length} 模块`);
