// 错误响应只带由我们定义的代号。禁止把 SQL、JSON 行、文件路径或堆栈发到界面或日志。
export class AuditError extends Error {
  constructor(code) {
    super(code);
    this.name = "AuditError";
    this.code = code;
  }
}

export function check(ok, code) {
  if (!ok) throw new AuditError(code);
}

export function safeCode(error) {
  if (error instanceof AuditError) return error.code;
  if (error?.errcode === 5 || error?.errcode === 6) return "busy";
  if (error?.code === "ERR_SQLITE_ERROR") return "database";
  if (["ENOENT", "EACCES", "EPERM"].includes(error?.code)) return "unavailable";
  return "unexpected";
}

export function parseRecord(text) {
  try {
    const record = JSON.parse(text);
    check(record && typeof record === "object" && !Array.isArray(record), "bad-record");
    return record;
  } catch {
    throw new AuditError("bad-record");
  }
}

export const isId = value => typeof value === "string" && value.length > 0 &&
  value.length <= 2048 && !/[\u0000-\u001f]/.test(value);
