// Finds DOIs in messy text: links, encoded links, citations, page addresses, punctuation.
//
// Where a DOI ends is often unclear: ";" and "<" end some citations but are part of some
// real DOIs. So each mention gives every plausible ending, and the caller compares all of
// them with the log on the device.

const PAIRS: Record<string, string> = { ")": "(", "]": "[", "}": "{", ">": "<" };
const TRAILING = /[.,;:'"*_`\u2019/]+$/;
const CHUNK = /10\.\d{4,9}\/[^\s"\u201c\u201d\u200b]+/gi;
const START = /(?<![a-z0-9.])10\.\d{4,9}\//gi;
/** Characters that may end a DOI, or may be part of it. */
const MAYBE_END = /[[\](){}<>|,;&'*\u2019\u2013\u2014]/g;
/** Characters that almost never belong to a DOI, and footnote marks such as "[1]". */
const LIKELY_END = /\]\(|[|&\u2013\u2014]|\[\d{1,3}\]$|<\/?[a-z]+>/i;
/** What publishers' web addresses add after the DOI. */
const PAGE = /(\/(full|html|pdf|epdf|pdfdirect|abstract|abs|meta|fulltext|summary|references)|\.(pdf|html?|full|full-text|abstract|long|short))$/i;

const count = (text: string, char: string) => text.split(char).length - 1;

export function decodePercent(text: string): string {
  return text.replace(/(%[0-9a-f]{2})+/gi, (part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
}

function trim(raw: string): string {
  let doi = raw.toLowerCase().replace(TRAILING, "");
  // Drop a closing bracket only if it was never opened: some real DOIs contain brackets.
  for (;;) {
    const last = doi.slice(-1);
    const open = PAIRS[last];
    if (!open || count(doi, last) <= count(doi, open)) return doi;
    doi = doi.slice(0, -1).replace(TRAILING, "");
  }
}

function withoutPage(doi: string): string {
  let result = doi;
  while (PAGE.test(result)) result = trim(result.replace(PAGE, ""));
  return result;
}

/** Every plausible reading of one mention, the likeliest first. */
function readings(raw: string): string[] {
  const whole = trim(raw.split(/[?#]/)[0] ?? "");
  const likely = trim(whole.slice(0, LIKELY_END.exec(whole)?.index));
  const cuts = [...whole.matchAll(MAYBE_END)].map((m) => trim(whole.slice(0, m.index)));
  const all = [likely, whole, ...cuts.reverse()].flatMap((doi) => {
    const plain = withoutPage(doi);
    // Preprint servers add a version, such as "v2".
    return [plain, doi, plain.replace(/v\d{1,2}$/, "")];
  });
  return [...new Set(all)].filter((doi) => /^10\.\d{4,9}\/.+/.test(doi));
}

/** One entry per DOI mentioned in the text, each with its readings. */
export function doiMentions(text: string): string[][] {
  const mentions = new Map<string, string[]>();
  for (const chunk of decodePercent(text).match(CHUNK) ?? []) {
    const starts = [...chunk.matchAll(START)].map((m) => m.index);
    starts.forEach((start, i) => {
      const own = readings(chunk.slice(start, starts[i + 1]));
      const joined = starts[i + 1] === undefined ? [] : readings(chunk.slice(start));
      const all = [...new Set([...own, ...joined])];
      if (all[0]) mentions.set(all[0], [...new Set([...(mentions.get(all[0]) ?? []), ...all])]);
    });
  }
  return [...mentions.values()];
}

/** The likeliest reading of each mention, to show the person what is being watched. */
export const extractDois = (text: string): string[] => doiMentions(text).map((readings) => readings[0]!);
