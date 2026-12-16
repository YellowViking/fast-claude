// Last line of defense for log output and error messages: masks anything that looks like a credential.
// Callers must still avoid logging secrets in the first place.

const SECRET_KEYS =
  'x-api-key|authorization|proxy-authorization|anthropic_api_key|anthropic_auth_token|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|token|secret|password';

const PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-***'],
  // URL user info (https://user:secret@host).
  [/\b(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1***@'],
  // Query parameters that carry credentials (?api-key=..., &token=...).
  [/([?&](?:api[_-]?key|apikey|key|access[_-]?token|token|auth|sig|signature|secret|password)=)[^&#\s"']+/gi, '$1***'],
  // key: value / key=value / "key": "value", with an optional auth scheme (Bearer, Basic, Token).
  [
    new RegExp(`((?<![A-Za-z0-9])"?(?:${SECRET_KEYS})"?\\s*[:=]\\s*"?)(?:(?:Bearer|Basic|Token)\\s+)?[^\\s",}&]+`, 'gi'),
    '$1***',
  ],
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 ***'],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}
