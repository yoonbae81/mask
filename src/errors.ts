export class MaskError extends Error {
  statusCode = 500;
  constructor(message: string) {
    super(message);
    this.name = "MaskError";
  }
}

// 가드가 잡은 원인 키워드 1건 (카테고리 + 매칭된 원문 문자열)
// NOTE: term 은 민감 원문이므로 클라이언트 응답 전용. 로그에는 넣지 않는다
// (logging.ts 의 로그 가드가 원문 포함 로그 라인을 통째로 차단한다).
export interface GuardTermMatch {
  category: string;
  term: string;
}

export class GuardTripped extends MaskError {
  override statusCode = 502;
  categories: Record<string, number> = {};
  matches: GuardTermMatch[] = [];
  constructor(message = "Guard tripped: sensitive terms detected in outbound request") {
    super(message);
    this.name = "GuardTripped";
  }
}

export class ConfigurationError extends MaskError {
  override statusCode = 500;
  constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}

export class UpstreamError extends MaskError {
  override statusCode = 502;
  constructor(message: string, statusCode = 502) {
    super(message);
    this.name = "UpstreamError";
    this.statusCode = statusCode;
  }
}
