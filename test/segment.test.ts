import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isImageTarget, segment, selectSection } from "../src/segment";
import { countWords } from "../src/text";

const here = dirname(fileURLToPath(import.meta.url));
const khiva = readFileSync(join(here, "fixtures", "khiva.md"), "utf8");

test("Khiva: 34 paragraphs, two sections, images on ¶23 and ¶32 (dev doc P0 acceptance)", () => {
  const seg = segment(khiva);
  const P = (n: number) => seg.paragraphs[n - 1]!;

  assert.equal(seg.paragraphs.length, 34);
  assert.deepEqual(seg.sections, ["希瓦（Khiva） 介紹", "正文"]);
  assert.equal(seg.headings.length, 4);

  // sections / subsections
  for (let n = 1; n <= 6; n++) assert.equal(P(n).section, "希瓦（Khiva） 介紹", `¶${n} section`);
  for (let n = 7; n <= 34; n++) assert.equal(P(n).section, "正文", `¶${n} section`);
  assert.equal(P(1).subsection, null);
  assert.equal(P(2).subsection, "城市特色與歷史");
  for (let n = 3; n <= 6; n++) assert.equal(P(n).subsection, "來自花剌子模的花拉子密");
  assert.equal(P(7).subsection, null);

  // list block is one paragraph
  assert.ok(P(2).text.startsWith("- **絲路綠洲**"));
  assert.equal(P(2).text.split("\n").length, 3);

  // images + captions
  const withImages = seg.paragraphs.filter((p) => p.has_image).map((p) => p.p);
  assert.deepEqual(withImages, [17, 23, 24, 26, 32]);
  assert.equal(P(23).caption, "當時的合照");
  assert.deepEqual(P(23).images, ["IMG_20260622_114251.jpg"]);
  assert.equal(P(32).caption, "來找我講話的小孩們");
  assert.equal(P(26).caption, "向我比讚的建築工人");
  assert.equal(P(17).caption, null);
  assert.equal(P(24).caption, null);
  // caption lines never become paragraphs
  assert.ok(!seg.paragraphs.some((p) => p.text === "當時的合照"));

  // scene breaks
  const breaks = seg.paragraphs.filter((p) => p.scene_break_before).map((p) => p.p);
  assert.deepEqual(breaks, [7, 12, 18, 25]);

  // key sentences land on the paragraphs the dev doc refers to
  assert.ok(P(31).text.includes("有也不會讓你們知道"));
  assert.ok(P(27).text.includes("滑手機"));
  assert.ok(P(32).text.includes("拿手機拍下我"));
  assert.ok(P(21).text.includes("Money, Money"));

  // line numbers are 0-based indexes into the original file
  assert.equal(P(1).line_start, 2);
  assert.equal(P(34).line_start, 94);
  assert.equal(P(23).line_end, 61); // extended over image + caption lines

  // word count is in the ~2,700 range the dev doc measured by hand
  assert.equal(seg.words, 2691); // dev doc measured ~2,700 by hand
});

test("Khiva: selectSection picks the heading scope under the cursor", () => {
  const seg = segment(khiva);
  const intro = selectSection(seg, 10); // inside ### 來自花剌子模的花拉子密
  assert.equal(intro.heading?.text, "來自花剌子模的花拉子密");
  assert.deepEqual(intro.paragraphs.map((p) => p.p), [3, 4, 5, 6]);

  const body = selectSection(seg, 60); // inside ## 正文
  assert.equal(body.heading?.text, "正文");
  assert.equal(body.paragraphs.length, 28);
  assert.equal(body.paragraphs[0]?.p, 7);
});

test("frontmatter, title heading, pending image; code blocks are left out", () => {
  const md = [
    "---",
    "storycraft_type: narrative_essay",
    'storycraft_theme: "回家"',
    "---",
    "# 我的標題",
    "",
    "## 第一節",
    "![[cover.png]]",
    "封面",
    "",
    "第一段。",
    "",
    "```",
    "code line 1",
    "",
    "code line 2",
    "```",
    "",
    "## 第二節",
    "第二段。",
  ].join("\n");
  const seg = segment(md);
  assert.equal(seg.body_start, 4);
  assert.deepEqual(seg.sections, ["第一節", "第二節"]); // the lone top heading is a title, not a section
  assert.equal(seg.paragraphs.length, 2);
  const first = seg.paragraphs[0]!;
  assert.equal(first.text, "第一段。");
  assert.equal(first.has_image, true); // image before any paragraph attaches forward
  assert.equal(first.caption, "封面");
  assert.equal(first.line_start, 10);
  assert.ok(!seg.paragraphs.some((p) => p.text.includes("code line")));
  assert.equal(seg.paragraphs[1]!.text, "第二段。");
  assert.equal(seg.paragraphs[1]!.section, "第二節");
  assert.equal(seg.paragraphs[1]!.line_start, 19);
});

test("countWords: CJK chars + Latin runs, markdown ignored", () => {
  assert.equal(countWords("希瓦（Khiva）是古城"), 6); // 希瓦是古城 = 5 CJK + Khiva
  assert.equal(countWords("**粗體** 與 [連結](https://x.y/a_(b)) 20 分鐘"), 8); // 粗體與連結分鐘 = 7 CJK + "20"
  assert.equal(countWords("![[img.png]]"), 0);
});

test("segment: the English translation of the Khiva article segments exactly like the original", () => {
  const en = segment(readFileSync(join(here, "fixtures", "khiva-en.md"), "utf8"));
  assert.equal(en.paragraphs.length, 34);
  assert.deepEqual(en.sections, ["About Khiva", "The story"]);
  assert.deepEqual(en.paragraphs.filter((p) => p.has_image).map((p) => p.p), [17, 23, 24, 26, 32]);
  assert.equal(en.paragraphs[22]?.caption, "The photo we took together");
  assert.equal(en.paragraphs[25]?.caption, "Builder giving me a thumbs-up");
  assert.equal(en.paragraphs[31]?.caption, "Kids who came over to talk");
  assert.deepEqual(en.paragraphs.filter((p) => p.scene_break_before).map((p) => p.p), [7, 12, 18, 25]);
  assert.match(en.paragraphs[30]?.text ?? "", /you would never know/);
});

const texts = (md: string) => segment(md).paragraphs.map((p) => p.text);
const starts = (md: string) => segment(md).paragraphs.map((p) => p.line_start);

test("comments: %% … %% and <!-- … --> are removed, inline and as blocks; line numbers stay right", () => {
  const md = [
    "第一段 %%私人筆記%% 結尾。", // 0
    "", // 1
    "%%", // 2
    "整段都是註解", // 3
    "", // 4
    "還是註解", // 5
    "%%", // 6
    "", // 7
    "第二段。", // 8
    "<!-- 隱藏 -->", // 9: comment-only line does not split the paragraph
    "第二段續。", // 10
    "", // 11
    "<!--", // 12
    "多行 HTML 註解", // 13
    "-->", // 14
    "第三段 <!-- a --> 中 %% b %% 尾。", // 15
    "", // 16
    "開頭 %% 跨行", // 17
    "註解 %% 收尾。", // 18
  ].join("\n");
  const seg = segment(md);
  assert.deepEqual(
    seg.paragraphs.map((p) => p.text),
    ["第一段  結尾。", "第二段。\n第二段續。", "第三段  中  尾。", "開頭 \n 收尾。"],
  );
  assert.deepEqual(seg.paragraphs.map((p) => [p.line_start, p.line_end]), [[0, 0], [8, 10], [15, 15], [17, 18]]);
});

test("comments: a heading inside a comment is not a heading; %% inside a code fence is code", () => {
  const md = ["%%", "## 草稿", "%%", "## 正文", "", "段落。", "", "~~~", "%% not a comment", "~~~", "", "後段。"].join("\n");
  const seg = segment(md);
  assert.deepEqual(seg.sections, ["正文"]);
  assert.deepEqual(seg.paragraphs.map((p) => [p.text, p.line_start]), [["段落。", 5], ["後段。", 11]]);
});

test("setext: --- or === directly under text is a heading, not a scene break", () => {
  const md = ["序。", "", "第一節", "---", "內文一。", "", "第二節", "===", "內文二。", "", "---", "", "內文三。"].join("\n");
  const seg = segment(md);
  assert.deepEqual(seg.headings.map((h) => [h.level, h.text, h.line]), [[2, "第一節", 2], [1, "第二節", 6]]);
  assert.deepEqual(seg.paragraphs.map((p) => p.text), ["序。", "內文一。", "內文二。", "內文三。"]);
  assert.deepEqual(seg.paragraphs.map((p) => p.scene_break_before), [false, false, false, true]);
  assert.equal(seg.paragraphs[1]!.subsection, "第一節");
  // a list followed by --- is a thematic break (CommonMark), not a heading
  const list = segment(["- a", "- b", "---", "after."].join("\n"));
  assert.equal(list.headings.length, 0);
  assert.equal(list.paragraphs[1]!.scene_break_before, true);
});

test("fences: the line after a closing fence starts a new paragraph; a ``` inside ~~~ does not close it", () => {
  assert.deepEqual(texts(["前段。", "```", "code", "```", "緊接的段落。"].join("\n")), ["前段。", "緊接的段落。"]);
  assert.deepEqual(starts(["前段。", "```", "code", "```", "緊接的段落。"].join("\n")), [0, 4]);
  const nested = ["~~~", "```", "inner", "~~~", "", "後段。"].join("\n");
  assert.deepEqual(texts(nested), ["後段。"]);
  assert.deepEqual(starts(nested), [5]);
  // a longer opener needs a closer at least as long
  assert.deepEqual(texts(["````", "```", "x", "````", "後段。"].join("\n")), ["後段。"]);
});

test("tables are left out of the scored paragraphs", () => {
  const md = ["前段。", "", "| 城 | 年 |", "| --- | :-: |", "| 希瓦 | 1592 |", "| 布哈拉 | 500 |", "", "後段。"].join("\n");
  const seg = segment(md);
  assert.deepEqual(seg.paragraphs.map((p) => [p.text, p.line_start]), [["前段。", 0], ["後段。", 7]]);
  // a pipe in ordinary prose is not a table
  assert.deepEqual(texts("他說 a | b 都行。\n第二行。"), ["他說 a | b 都行。\n第二行。"]);
});

test("only image files count as images; transcluded notes do not", () => {
  const md = ["第一段。", "", "![[Other note]]", "短行", "", "第二段。", "", "![[photo.JPG|300]]", "", "第三段。", "", "![[note#Heading]]", "![[scan.HEIC]] ![[draft.md]]", "", "第四段。", "", "![alt](pics/a%20b.webp \"title\")", "", "第五段。", "", "![](Other%20note.md)"].join("\n");
  const seg = segment(md);
  // the transclusion line is skipped, not a paragraph, and the short line after it is prose, not a caption
  assert.deepEqual(seg.paragraphs.map((p) => p.text), ["第一段。", "短行", "第二段。", "第三段。", "第四段。", "第五段。"]);
  const imgs = Object.fromEntries(seg.paragraphs.map((p) => [p.text, p.images]));
  assert.deepEqual(imgs["第一段。"], []);
  assert.equal(seg.paragraphs[0]!.caption, null);
  assert.deepEqual(imgs["第二段。"], ["photo.JPG"]);
  assert.deepEqual(imgs["第三段。"], ["scan.HEIC"]);
  assert.deepEqual(imgs["第四段。"], ['pics/a%20b.webp "title"']);
  assert.deepEqual(imgs["第五段。"], []);
  assert.equal(seg.paragraphs.find((p) => p.text === "第五段。")!.has_image, false);
});

test("isImageTarget: extension whitelist, case-insensitive", () => {
  for (const t of ["a.png", "b.JPG", "c.jpeg", "d.gif", "e.webp", "f.svg", "g.heic", "h.BMP", "i.avif", "folder/x y.Png"]) assert.equal(isImageTarget(t), true, t);
  for (const t of ["Other note", "note.md", "note#Heading", "doc.pdf", "clip.mp4", "png", "My png notes"]) assert.equal(isImageTarget(t), false, t);
  assert.equal(isImageTarget("pic.png#right"), true);
  assert.equal(isImageTarget("<my pic.jpg>", true), true);
  assert.equal(isImageTarget("https://example.com/a.png?w=200", true), true);
  assert.equal(isImageTarget("https://example.com/image", true), true);
  assert.equal(isImageTarget("data:image/png;base64,AAAA", true), true);
  assert.equal(isImageTarget("Other%20note.md", true), false);
  assert.equal(isImageTarget("notes/plan", true), false);
});
