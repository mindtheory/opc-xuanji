#!/usr/bin/env node
/**
 * check-traceability.mjs —— 调用 matrix-driven-dev 技能的追溯检查（补充检查单，不阻断）。
 *
 * 两处项目适配（均不改 spec 源）：
 *  1) ID 兼容：技能正则要求 `UC-<域>-<NNN>`，OPC-玄机 沿用 `UC-<NNN>`；仅在临时副本里规范成 `UC-OPC-<NNN>` 供解析。
 *  2) 权限码过滤：OPC-玄机 按 L1 档位不启用权限码模型，故过滤 permission/权限码 相关项并注明 N/A；
 *     若后续启用权限模型，去掉过滤即可。
 *
 * 用法：node scripts/check-traceability.mjs
 * 退出码：始终 0（补充检查单不阻断）；结论写入 docs/过程资产/trace-report.md。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const MODEL = path.join(ROOT, "model.yaml");
const skill = path.join(os.homedir(), ".dsh", "skills", "matrix-driven-dev", "scripts", "check-traceability.mjs");

if (!fs.existsSync(MODEL)) { console.error("[FAIL] 未找到 model.yaml；请先运行 npm run gen:model"); process.exit(0); }

const normalized = fs.readFileSync(MODEL, "utf8").replace(/(^|\s)(UC)-(\d{3})(\s|:|$)/gm, "$1$2-OPC-$3$4");
const tmp = path.join(os.tmpdir(), `opc-trace-model-${process.pid}.yaml`);
fs.writeFileSync(tmp, normalized, "utf8");
const tmpOut = path.join(os.tmpdir(), `opc-trace-report-${process.pid}.md`);

const r = spawnSync(process.execPath, [skill, "--root", ROOT, "--model", tmp, "--out", tmpOut, "--no-fail"], { encoding: "utf8", cwd: ROOT });
const N_NA = /permission|权限码|权限未|scope/;
const lines = (r.stdout || "").split("\n");
const kept = lines.filter((l) => !N_NA.test(l));
const filtered = lines.length - kept.length;
kept.forEach((l) => l.trim() && console.log(l));

const outDir = path.join(ROOT, "docs", "过程资产");
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, "trace-report.md");
let report = "";
try { report = fs.readFileSync(tmpOut, "utf8"); } catch { report = "# 追溯一致性报告\n"; }
const reportKept = report.split("\n").filter((l) => !N_NA.test(l)).join("\n");
const header = `> 本报告为 matrix-driven-dev 补充检查单（不阻断）。已按 L1 档位过滤 ${filtered} 条权限码相关项（N/A）。\n> ID 兼容：检查时临时把 UC-<NNN> 规范为 UC-OPC-<NNN>，spec 源不改。\n\n`;
fs.writeFileSync(out, header + reportKept, "utf8");
try { fs.unlinkSync(tmp); fs.unlinkSync(tmpOut); } catch { /* 忽略 */ }
console.log(`[trace] 补充检查单完成（不阻断）；过滤权限码项 ${filtered} 条；报告：${path.relative(ROOT, out)}`);
process.exit(0);
