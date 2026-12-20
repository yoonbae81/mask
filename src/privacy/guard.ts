import { GuardTripped, type GuardTermMatch } from "../errors.ts";
import type { TermSet } from "./terms.ts";

const RE_ASCII_W = /^[A-Za-z0-9]$/;
const RE_HANGUL_CJK = /^[\uac00-\ud7a3\u1100-\u11ff\u3130-\u318f\u4e00-\u9fff\u3400-\u4dbf]$/;

function isAsciiW(ch: string | undefined): boolean {
  return !!ch && RE_ASCII_W.test(ch);
}

function isHangulOrCjk(ch: string | undefined): boolean {
  return !!ch && RE_HANGUL_CJK.test(ch);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface CompiledGuardRule {
  category: string;
  regex: RegExp;
}

const guardRulesCache = new WeakMap<TermSet, CompiledGuardRule[]>();

export function getCompiledGuardRules(termSet: TermSet): CompiledGuardRule[] {
  const cached = guardRulesCache.get(termSet);
  if (cached) {
    return cached;
  }

  // PERF-39: Early return empty array if termSet has no terms and no patterns
  if (termSet.totalTermsCount === 0 && termSet.activePatterns().length === 0) {
    const emptyRules: CompiledGuardRule[] = [];
    guardRulesCache.set(termSet, emptyRules);
    return emptyRules;
  }

  const rules: CompiledGuardRule[] = [];

  // 1. Literal terms scan
  for (const [catName, catInfo] of termSet.categories.entries()) {
    for (const termItem of catInfo.terms) {
      const term = termItem.term;
      if (!term) continue;

      const first = term[0];
      const last = term[term.length - 1];

      let left = "";
      if (isAsciiW(first)) {
        left = `(?<![A-Za-z0-9])`;
      } else if (termItem.boundary === "strict" && isHangulOrCjk(first)) {
        left = `(?<![\\uac00-\\ud7a3\\u1100-\\u11ff\\u3130-\\u318f\\u4e00-\\u9fff\\u3400-\\u4dbf])`;
      }

      let right = "";
      if (isAsciiW(last)) {
        right = `(?![A-Za-z0-9])`;
      }

      const body = term.split(/\s+/).map((p) => escapeRe(p)).join("\\s+");
      const re = new RegExp(`${left}${body}${right}`, isAsciiW(first) ? "i" : "");
      rules.push({ category: catName, regex: re });
    }
  }

  // 2. Pattern (regex) scan
  for (const pat of termSet.activePatterns()) {
    const re = new RegExp(pat.regex.source, pat.regex.flags.replace("g", ""));
    rules.push({ category: pat.category, regex: re });
  }

  guardRulesCache.set(termSet, rules);
  return rules;
}

export function scanPayloadForLeaks(
  serializedBody: string,
  termSet: TermSet,
  options: { earlyExit?: boolean } = {}
): Record<string, number> {
  return scanPayloadForLeaksDetailed(serializedBody, termSet, options).categories;
}

// 가드 위반 스캔 + 원인 키워드 수집. maxMatches 기본 10, 키워드별 80자 절단 —
// 대형 페이로드 오염 방지. earlyExit 시 첫 매칭 규칙에서 중단(기존 동작 유지).
export function scanPayloadForLeaksDetailed(
  serializedBody: string,
  termSet: TermSet,
  options: { earlyExit?: boolean; maxMatches?: number } = {}
): { categories: Record<string, number>; matches: GuardTermMatch[] } {
  const categories: Record<string, number> = {};
  const matches: GuardTermMatch[] = [];
  const maxMatches = options.maxMatches ?? 10;
  const rules = getCompiledGuardRules(termSet);

  for (const rule of rules) {
    rule.regex.lastIndex = 0;
    const m = rule.regex.exec(serializedBody);
    if (m) {
      categories[rule.category] = (categories[rule.category] || 0) + 1;
      if (matches.length < maxMatches) {
        matches.push({ category: rule.category, term: m[0].slice(0, 80) });
      }
      if (options.earlyExit) {
        break;
      }
    }
  }

  return { categories, matches };
}

export function assertNoLeakGuard(
  serializedBody: string,
  termSet: TermSet,
  guardEnabled: "on" | "off" = "on"
) {
  if (guardEnabled === "off") {
    return;
  }

  // SEC-47 & SEC-78: Strip zero-width and bidi control characters before leak detection
  const cleanBody = serializedBody.replace(
    /[\u200B-\u200D\u2060\uFEFF\u202A-\u202E\u2066-\u2069]/g,
    ""
  );

  // P-02: Early exit on first detected leak. matches 에 원인 키워드를 실어
  // 502 응답(/activityLog)에서 디버깅에 쓸 수 있게 한다.
  const { categories: tripped, matches } = scanPayloadForLeaksDetailed(cleanBody, termSet, {
    earlyExit: true,
  });
  const trippedCount = Object.keys(tripped).length;

  if (trippedCount > 0) {
    const error = new GuardTripped(
      "Outbound request blocked by privacy guard: sensitive terms detected"
    );
    error.categories = tripped;
    error.matches = matches;
    throw error;
  }
}
