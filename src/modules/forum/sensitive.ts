// Filtro de dado sensível do fórum.
//
// Não bloqueia nada: o texto que parece ter dado pessoal ou credencial vai para a fila
// de aprovação, mesmo vindo de membro. A ideia é pegar o descuido (colar o resultado de
// uma consulta, um print com CPF, um .env); quem quer burlar escreve "1 2 3 . 4 5 6...".
// Por isso os padrões preferem errar para o lado de mandar para a fila.
//
// Só o tipo do achado sai daqui, nunca o valor: nem o log nem a resposta repetem o dado.

export type SensitiveKind = 'cpf' | 'cartao' | 'email' | 'telefone' | 'credencial';

export const SENSITIVE_LABELS: Record<SensitiveKind, string> = {
  cpf: 'CPF',
  cartao: 'número de cartão',
  email: 'email',
  telefone: 'telefone',
  credencial: 'senha, token ou chave de acesso',
};

const digits = (s: string) => s.replace(/\D/g, '');

export function isValidCpf(raw: string): boolean {
  const d = digits(raw);
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  // dígito verificador: pesos decrescentes a partir de len + 1
  const check = (len: number) => {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(d[i]) * (len + 1 - i);
    const r = (sum * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return check(9) === Number(d[9]) && check(10) === Number(d[10]);
}

function luhn(d: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = Number(d[i]);
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

// CPF com ou sem pontuação (123.456.789-09 ou 12345678909)
const CPF_RE = /(?<!\d)\d{3}\.?\d{3}\.?\d{3}-?\d{2}(?!\d)/g;

// 13 a 19 dígitos, com espaço ou hífen opcional entre eles
const CARD_RE = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
// domínios de exemplo e o do próprio site não contam
const EMAIL_IGNORED_DOMAINS = /^(?:.*\.)?(?:example\.(?:com|org|net)|exemplo\.com(?:\.br)?|rathole\.com\.br|localhost)$/i;

// Telefones brasileiros. Número solto de 10 dígitos não entra (timestamp Unix tem 10 dígitos).
const PHONE_RES = [
  /\+55[\s.-]?\(?[1-9]{2}\)?[\s.-]?9?\d{4}[\s.-]?\d{4}(?!\d)/, // +55 11 98765-4321
  /\(\s?[1-9]{2}\s?\)[\s.-]?9?\d{4}[\s.-]?\d{4}(?!\d)/, //         (11) 98765-4321
  /(?<!\d)[1-9]{2}[\s.-]9?\d{4}[\s.-]\d{4}(?!\d)/, //               11 98765-4321
  /(?<!\d)[1-9]{2}9\d{8}(?!\d)/, //                                 11987654321 (celular)
  /(?<!\d)9\d{4}-\d{4}(?!\d)/, //                                   98765-4321
];

// "senha: xyz", "password=xyz", "api_key: xyz", "token=xyz"
const CREDENTIAL_ASSIGN_RE =
  /\b(?:senha|password|passwd|pass|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|token)\b\s*[:=]\s*["']?([^\s"'`]{4,})/gi;
// valores que aparecem em código de exemplo e não são segredo
const PLACEHOLDER_VALUE_RE =
  /^(?:string|number|boolean|null|undefined|true|false|none|any|str|int|required|optional|process\.env.*|os\.environ.*|os\.getenv.*|env\..*|\$\{?\w+\}?|<[^>]*>|\*+|x+|\.{3,}|sua_?senha|your_?password|changeme)[,;)]*$/i;

const CREDENTIAL_RES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/, //                               AWS
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/, //                     GitHub
  /\bgithub_pat_[A-Za-z0-9_]{22,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, //                     Slack
  /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/, //                  Stripe
  /\bAIza[0-9A-Za-z_-]{35}\b/, //                          Google
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT
  /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i, //        postgres://user:senha@host
  // combo de vazamento: email:senha (não pega git@github.com:user/repo, que tem "/")
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}:[^\s:@/]{4,}(?=\s|$)/m,
];

function hasCpf(text: string) {
  return [...text.matchAll(CPF_RE)].some((m) => isValidCpf(m[0]));
}

function hasCard(text: string) {
  return [...text.matchAll(CARD_RE)].some((m) => {
    const d = digits(m[0]);
    return d.length >= 13 && d.length <= 19 && /^[2-6]/.test(d) && luhn(d);
  });
}

function hasEmail(text: string) {
  return [...text.matchAll(EMAIL_RE)].some((m) => !EMAIL_IGNORED_DOMAINS.test(m[1]));
}

function hasPhone(text: string) {
  return PHONE_RES.some((re) => re.test(text));
}

function hasCredential(text: string) {
  if (CREDENTIAL_RES.some((re) => re.test(text))) return true;
  return [...text.matchAll(CREDENTIAL_ASSIGN_RE)].some((m) => !PLACEHOLDER_VALUE_RE.test(m[1]));
}

/** Tipos de dado sensível encontrados nos textos (vazio = nada encontrado). */
export function detectSensitive(...texts: Array<string | null | undefined>): SensitiveKind[] {
  const text = texts.filter(Boolean).join('\n');
  if (!text) return [];
  const found: SensitiveKind[] = [];
  if (hasCpf(text)) found.push('cpf');
  if (hasCard(text)) found.push('cartao');
  if (hasEmail(text)) found.push('email');
  if (hasPhone(text)) found.push('telefone');
  if (hasCredential(text)) found.push('credencial');
  return found;
}

export function describeSensitive(kinds: SensitiveKind[]): string[] {
  return kinds.map((k) => SENSITIVE_LABELS[k]);
}
