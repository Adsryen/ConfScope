#!/usr/bin/env node
// Windows 安装包脚本的「身份」闸门。
//
// 为什么需要它：build/windows/installer/project.nsi 是手写的（每用户安装、让位覆盖、零终止、
// 升级时保留数据），但 wails 在没有这个文件时会**用默认模板重新生成一份**。一旦有人跑
// `wails build -clean -nsis` 之后再提交，仓库里就会静默变成默认模板：装包照编、CI 照绿，
// 只是线上安装程序退化成「拿锁着的 exe 没办法，只能干等」——这正是用户报的形态。
// （2026-12-12 实测：工作区里那份就变成默认模板了，677 行差异没人察觉。）
//
// 判据只用有辨识度的东西：手写版的特征函数/文案必须在，默认模板的招牌注释必须不在。
// 用法：node scripts/check-installer-script.mjs [--print-expected]
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const file = path.join(root, "build", "windows", "installer", "project.nsi");

const MUST = [
  ["Function ensureSlotFree", "覆盖前的单点闸门（等退出 / 让位覆盖）"],
  ["Call ensureSlotFree", "闸门必须被安装 Section 调用"],
  ["Function parkLockedSlot", "等不到退出时的第第二条出路：改名让位"],
  ["LangString CS_APP_RUNNING_ASK", "应用还在跑时要问用户一句（关掉了 / 继续等 / 退出安装）"],
  ["LangString CS_WAITING", "「等待 ConfScope 退出」的进 strings 判据"],
];
// 默认模板的招牌注释：出现就说明这份脚本被 wails 覆盖掉了
const FORBIDDEN = [["Please note: Template replacements don't work in this file", "wails 默认模板"]];
// 零终止红线（与 tests/ux 的 B 组同口径，这里只做源码级兜底）
const KILL_SHAPES = [/taskkill/i, /\bnsExec\b/i, /Process::Kill/i, /\bExecWait\b/i];

// --installer <path>：对**编出来的安装包**验身份。
// 为什么还要这一道：wails build -clean -nsis 会把 project.nsi 用默认模板重新生成再编译，
// 源码闸门（上面那段）拦不住它 —— 2026-12-12 实测 r5 的 Release 资产里连一条手写文案都没有，
// 线上装包退化成「只能等锁着的 exe」。所以产物必须自己带指纹。
const installerFlag = process.argv.indexOf("--installer");
if (installerFlag >= 0) {
  const target = process.argv[installerFlag + 1];
  if (!target) {
    console.error("check-installer-script: --installer 需要一个路径");
    process.exit(1);
  }
  const buf = fs.readFileSync(target);
  // 安装包里的字符串是压缩块，不能直接在字节里找：复用 check-installer-strings 的
  // 「先解头部块、再抽 UTF-16LE 串」那套（它已经在 CI 里跑了两年，编码口径一致）。
  const { headerBlocks, utf16Runs } = await import("./check-installer-strings.mjs");
  const runs = headerBlocks(buf).flatMap((block) => utf16Runs(block.data, 4));
  const haystack = runs.join("\n");
  // 三条都是手写脚本独有的，且不会随文案微调失效（实测：LangString 里的长句可能被拆成多段 run）
  const markers = ["install.json", "等待 ConfScope 退出", "让位"];
  const missing = markers.filter((m) => !haystack.includes(m));
  if (missing.length > 0) {
    console.error(`check-installer-script: FAIL（产物 ${target}）`);
    console.error("  这份安装包里没有手写脚本的指纹：" + missing.join(" / "));
    console.error("  多半是构建时被 wails 的默认模板覆盖了（wails build -clean -nsis 会重新生成 project.nsi）。");
    process.exit(1);
  }
  console.log(`check-installer-script: ok (installer=${target} markers=${markers.length})`);
  process.exit(0);
}

const raw = fs.readFileSync(file);
const bytes = [...raw.subarray(0, 3)];
const bomOk = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
const text = raw.toString("utf8").replace(/^\uFEFF/, "");

const problems = [];
if (!bomOk) {
  problems.push("文件开头没有 UTF-8 BOM：Windows 的 makensis 会按宿主 ANSI 码页读源码，中文文案变乱码（v1.9.9 事故）");
}
for (const [needle, why] of MUST) {
  if (!text.includes(needle)) problems.push(`缺「${needle}」：${why}`);
}
for (const [needle, why] of FORBIDDEN) {
  if (text.includes(needle)) problems.push(`出现了${why}的招牌注释：这份 project.nsi 被 wails 覆盖了，手写逻辑已丢`);
}
for (const shape of KILL_SHAPES) {
  if (shape.test(text)) problems.push(`出现 ${shape}：安装程序的红线是零终止、不起隐藏进程`);
}

if (problems.length > 0) {
  console.error("check-installer-script: FAIL");
  for (const problem of problems) console.error("  - " + problem);
  console.error("");
  console.error("恢复办法：git checkout -- build/windows/installer/project.nsi");
  console.error("另注意：wails build -clean -nsis 在没有该文件时会生成默认模板，别把生成结果提交上去。");
  process.exit(1);
}
console.log(`check-installer-script: ok (bom=1 must=${MUST.length} forbidden=${FORBIDDEN.length} redlines=${KILL_SHAPES.length})`);
