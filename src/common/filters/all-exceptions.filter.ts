import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request, Response } from 'express';
import { ensureRequestId } from '../request-id';
import { captureServerError } from './sentry';

/**
 * Filtro global de erros (eng-qualidade-04 — contrato 7 da Onda 0).
 *
 * - Todo erro sai com `requestId` no corpo (e `X-Request-Id` no cabeçalho).
 * - As mensagens PADRÃO do Nest/Express em inglês viram português; mensagens
 *   próprias (já em português) e respostas estruturadas ficam como estão —
 *   `code`, `retryAfter` e qualquer outro campo nunca são apagados.
 * - `message` é sempre texto: a lista de validação sai unida por "; " e
 *   também em `messages` (lista).
 * - 5xx: mensagem genérica com o código (o detalhe técnico não vai ao
 *   usuário), log com requestId, método e rota — sem corpo, query ou dado
 *   pessoal — e envio ao Sentry quando ligado.
 * - Erros de cliente que não são HttpException (corpo grande demais do
 *   body-parser, conflitos conhecidos do Prisma) saem com o status certo, não 500.
 */
export const ERROR_MESSAGES = {
  401: 'Sessão expirada ou inválida. Entre novamente.',
  403: 'Você não tem permissão para fazer isso.',
  404: 'Recurso não encontrado.',
  429: 'Muitas tentativas. Aguarde um pouco e tente de novo.',
} as const;

export const internalErrorMessage = (requestId: string) =>
  `Erro interno. Se persistir, informe o código ${requestId}.`;

/** Mensagens padrão (em inglês) por status — só estas são traduzidas. */
const DEFAULT_MESSAGES: Record<number, RegExp> = {
  400: /^bad request$/i,
  401: /^unauthorized$/i,
  403: /^forbidden( resource)?$/i,
  404: /^(not found|cannot (get|post|put|patch|delete|head|options) .*)$/i,
  405: /^method not allowed$/i,
  409: /^conflict$/i,
  413: /^(payload|request entity) too large$/i,
  415: /^unsupported (content encoding|charset)\b/i,
  429: /too many requests/i,
};

const EXTRA_MESSAGES: Record<number, string> = {
  400: 'Requisição inválida.',
  405: 'Operação não permitida.',
  409: 'Conflito com o estado atual do registro.',
  413: 'Conteúdo grande demais.',
  415: 'Formato de envio não aceito.',
};

/**
 * Mensagens em inglês de bibliotecas que chegam como texto próprio: o limite
 * de tamanho do upload (multer → 413 "File too large") e as padrão do
 * class-validator nas listas de validação (DTO sem `message`).
 */
const LIBRARY_MESSAGES: Array<[RegExp, (...groups: string[]) => string]> = [
  [/^file too large$/i, () => 'O arquivo passa do tamanho permitido. Escolha um arquivo menor.'],
  [/^too many files$/i, () => 'Arquivos demais no mesmo envio.'],
  [/^property (\S+) should not exist$/, (field) => `Campo não permitido: ${field}`],
  [/^(\S+) should not be empty$/, (field) => `O campo ${field} é obrigatório`],
  [/^(\S+) must be an email$/, (field) => `O campo ${field} precisa ser um e-mail válido`],
  [/^(\S+) must be longer than or equal to (\d+) characters$/, (field, n) => `O campo ${field} precisa ter pelo menos ${n} caracteres`],
  [/^(\S+) must be shorter than or equal to (\d+) characters$/, (field, n) => `O campo ${field} pode ter no máximo ${n} caracteres`],
  [/^(\S+) must be a string$/, (field) => `O campo ${field} precisa ser um texto`],
  [/^(\S+) must be one of the following values: /, (field) => `O campo ${field} tem um valor inválido`],
  [/^(\S+) must be an? (UUID|valid enum value)$/, (field) => `O campo ${field} tem um valor inválido`],
  [/^(\S+) must be a valid ISO 8601 date string$/, (field) => `O campo ${field} precisa ser uma data válida`],
  [/^(\S+) must be a boolean value$/, (field) => `O campo ${field} precisa ser verdadeiro ou falso`],
  [/^(\S+) must be (an integer number|a number conforming to the specified constraints)$/, (field) => `O campo ${field} precisa ser um número`],
  [/^(\S+) must not be less than (\S+)$/, (field, n) => `O campo ${field} precisa ser no mínimo ${n}`],
  [/^(\S+) must not be greater than (\S+)$/, (field, n) => `O campo ${field} pode ser no máximo ${n}`],
  [/^(\S+) must be an array$/, (field) => `O campo ${field} precisa ser uma lista`],
  [/^(\S+) must be a Date instance$/, (field) => `O campo ${field} precisa ser uma data válida`],
  // JSON malformado (o Nest repassa a mensagem do V8) e endereço com % inválido
  [/(JSON at position|is not valid JSON|end of JSON input)/i, () => 'Dados inválidos na requisição.'],
  [/^Failed to decode param /, () => 'Endereço inválido na requisição.'],
];

const translateLibraryMessage = (message: unknown): unknown => {
  if (typeof message !== 'string') return message;
  const text = message.trim();
  for (const [pattern, render] of LIBRARY_MESSAGES) {
    const match = pattern.exec(text);
    if (match) return render(...match.slice(1));
  }
  return message;
};

const isDefaultMessage = (status: number, message: unknown): boolean => {
  if (message === undefined || message === null || message === '') return true;
  if (typeof message !== 'string') return false;
  const pattern = DEFAULT_MESSAGES[status];
  return !!pattern && pattern.test(message.trim());
};

/** Mensagem final: traduz a padrão, preserva a própria (string ou lista de validação). */
export const translateMessage = (status: number, message: unknown, requestId: string): unknown => {
  if (status >= 500) return internalErrorMessage(requestId);
  if (!isDefaultMessage(status, message)) {
    return Array.isArray(message) ? message.map(translateLibraryMessage) : translateLibraryMessage(message);
  }
  return (ERROR_MESSAGES as Record<number, string>)[status] ?? EXTRA_MESSAGES[status] ?? message;
};

/**
 * Lista de validação num texto só: telas que mostram `message` direto (avisos
 * do painel e do app) emendavam as frases ("O nome é obrigatórioO telefone é
 * inválido"). Repetidas saem uma vez; com mais de uma, o ponto final de cada
 * uma sai e elas vão separadas por "; ".
 */
export const joinMessages = (list: unknown[]): string => {
  const items = [...new Set(list.map((item) => String(item ?? '').trim()).filter(Boolean))];
  if (items.length <= 1) return items[0] ?? '';
  return items.map((item) => item.replace(/[\s.;]+$/, '')).join('; ');
};

/**
 * 5xx com mensagem própria em português (ex.: 503 "SMS indisponível") é
 * mantida; só a padrão/inesperada vira a genérica com o código.
 */
const serverMessage = (status: number, message: unknown, requestId: string, handled: boolean): unknown => {
  if (handled && typeof message === 'string' && message && !/^(internal server error|bad gateway|service unavailable|gateway timeout|not implemented)$/i.test(message.trim())) {
    return message;
  }
  return internalErrorMessage(requestId);
};

/**
 * Conflitos do Prisma que são do pedido, não defeito do servidor: duplo toque
 * em "excluir" (P2025), corrida em cadastro com campo único (P2002), registro
 * referenciado por outros (P2003/P2014). A mensagem original nunca vai ao
 * usuário (traz trechos da consulta).
 */
const PRISMA_CLIENT_ERRORS: Record<string, { status: number; message: string }> = {
  P2025: { status: HttpStatus.NOT_FOUND, message: 'Registro não encontrado (pode ter sido removido).' },
  P2002: { status: HttpStatus.CONFLICT, message: 'Já existe um registro com esses dados.' },
  P2003: { status: HttpStatus.CONFLICT, message: 'Este registro está ligado a outros dados e não pôde ser alterado ou removido.' },
  P2014: { status: HttpStatus.CONFLICT, message: 'Este registro está ligado a outros dados e não pôde ser alterado ou removido.' },
};

/**
 * Erro de cliente que chega sem ser HttpException: conflito conhecido do
 * Prisma, ou erro do body-parser (http-errors com `expose`, ex.: corpo acima
 * de 2 MB → 413, corpo comprimido → 415), que o Nest repassa cru.
 */
const clientErrorOf = (exception: unknown): { status: number; message: unknown; prismaCode?: string } | null => {
  if (exception instanceof Prisma.PrismaClientKnownRequestError) {
    const mapped = PRISMA_CLIENT_ERRORS[exception.code];
    return mapped ? { ...mapped, prismaCode: exception.code } : null;
  }
  if (exception && typeof exception === 'object') {
    const error = exception as { status?: unknown; statusCode?: unknown; expose?: unknown; message?: unknown };
    const status = Number(error.status ?? error.statusCode);
    if (error.expose === true && status >= 400 && status < 500) return { status, message: error.message };
  }
  return null;
};

/** Rota sem ids nem query: o padrão do Express ("/api/v1/users/:id") quando houver. */
const routeOf = (req: Request | undefined): string => {
  if (!req) return '-';
  const pattern = (req as any).route?.path;
  if (typeof pattern === 'string') return `${req.baseUrl ?? ''}${pattern}`;
  return String(req.path ?? req.url ?? '-').split('?')[0];
};

/** Descrição do erro para o log, sem dado pessoal (erros do Prisma podem trazer valores da consulta). */
const describeForLog = (exception: unknown): string => {
  if (!(exception instanceof Error)) return typeof exception;
  const frames = (exception.stack ?? '').split('\n').slice(1, 6).join('\n');
  const code = (exception as any).code ? ` code=${(exception as any).code}` : '';
  if (exception.name.startsWith('PrismaClient')) return `${exception.name}${code}\n${frames}`;
  return `${exception.name}${code}: ${exception.message.slice(0, 300)}\n${frames}`;
};

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('HttpError');

  catch(exception: unknown, host: ArgumentsHost) {
    if (host.getType() !== 'http') throw exception;
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();
    const requestId = ensureRequestId(req as any, res);

    const handled = exception instanceof HttpException;
    const clientError = handled ? null : clientErrorOf(exception);
    const status = handled ? exception.getStatus() : (clientError?.status ?? HttpStatus.INTERNAL_SERVER_ERROR);

    let body: Record<string, any>;
    if (clientError) {
      body = { statusCode: status, message: clientError.message };
      if (clientError.prismaCode) {
        this.logger.warn(`[${requestId}] ${req?.method ?? '-'} ${routeOf(req)} → ${status} Prisma ${clientError.prismaCode}`);
      }
    } else if (handled) {
      const response = exception.getResponse();
      body =
        typeof response === 'string'
          ? { statusCode: status, message: response }
          : { ...(response as Record<string, any>) };
      if (body.statusCode === undefined) body.statusCode = status;
    } else {
      body = { statusCode: status, error: 'Internal Server Error' };
    }

    body.message =
      status >= 500
        ? serverMessage(status, body.message, requestId, handled)
        : translateMessage(status, body.message, requestId);
    if (Array.isArray(body.message)) {
      // `message` sempre texto; a lista (já traduzida) continua em `messages`
      body.messages = body.message;
      body.message = joinMessages(body.message) || translateMessage(status, undefined, requestId);
    }
    body.requestId = requestId;

    if (status >= 500) {
      const route = routeOf(req);
      this.logger.error(`[${requestId}] ${req?.method ?? '-'} ${route} → ${status} ${describeForLog(exception)}`);
      captureServerError(exception, { requestId, method: req?.method, route, status });
    }

    if (res.headersSent) return;
    res.status(status).json(body);
  }
}
