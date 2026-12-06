import { test } from "node:test";
import assert from "node:assert/strict";
import { type LineSource, locateParagraph } from "../src/locate";

function doc(lines: string[]): LineSource {
  return { lineCount: () => lines.length, getLine: (i) => lines[i] ?? "" };
}

const same = "He walked into the market at Khiva and stopped";
const lines = [
  "# Title",
  "",
  `${same} by the well.`,
  "",
  `${same} by the gate.`,
  "",
  "Another paragraph.",
];

test("locateParagraph: the recorded line wins when it still matches", () => {
  assert.equal(locateParagraph(doc(lines), { text: `${same} by the gate.`, line_start: 4 }), 4);
});

test("locateParagraph: paragraphs that open alike are told apart by a longer prefix", () => {
  // lines shifted by two (something was inserted above); the 20-char probe alone would hit line 2 first
  const shifted = ["# Title", "", "new", "", ...lines.slice(2)];
  assert.equal(locateParagraph(doc(shifted), { text: `${same} by the gate.`, line_start: 4 }), 6);
  assert.equal(locateParagraph(doc(shifted), { text: `${same} by the well.`, line_start: 2 }), 4);
});

test("locateParagraph: with an edited opening, the short-prefix match nearest the recorded line is used", () => {
  const edited = ["# Title", "", `${same} by the (edited) well.`, "", `${same} by the (edited) gate.`, ""];
  assert.equal(locateParagraph(doc(edited), { text: `${same} by the gate.`, line_start: 5 }), 4);
  assert.equal(locateParagraph(doc(edited), { text: `${same} by the well.`, line_start: 1 }), 2);
});

test("locateParagraph: no match falls back to the recorded line, clamped", () => {
  assert.equal(locateParagraph(doc(lines), { text: "Gone entirely.", line_start: 3 }), 3);
  assert.equal(locateParagraph(doc(lines), { text: "Gone entirely.", line_start: 99 }), lines.length - 1);
  assert.equal(locateParagraph(doc([]), { text: "x", line_start: 3 }), 0);
});

test("locateParagraph: multi-line paragraphs match on their first line; CJK prefixes count characters", () => {
  const zh = ["", "我們在希瓦的城門口遇到一群小孩，他們圍著我們要筆。", "第二行"];
  assert.equal(locateParagraph(doc(zh), { text: "我們在希瓦的城門口遇到一群小孩，他們圍著我們要筆。\n第二行", line_start: 0 }), 1);
});
