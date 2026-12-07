import { Converter } from "opencc-js/t2cn";
import { scriptCaptions, type ScriptSegment } from "./manuscript-view.ts";

let simplify: ReturnType<typeof Converter> | undefined;

function simplifiedText(text: string) {
  simplify ??= Converter({ from: "t", to: "cn" });
  return simplify(text);
}

export function simplifiedManuscriptParagraphs(paragraphs: readonly string[]) {
  return paragraphs.map(simplifiedText);
}

export function simplifiedManuscriptCaptions(rows: ScriptSegment[]) {
  return scriptCaptions(rows.map(row => ({ ...row, text: simplifiedText(row.text) })));
}
