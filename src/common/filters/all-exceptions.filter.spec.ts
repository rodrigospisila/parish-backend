import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { Prisma } from '@prisma/client';
import { AllExceptionsFilter, ERROR_MESSAGES, internalErrorMessage } from './all-exceptions.filter';
import { ensureRequestId, generateRequestId, pickRequestId, requestIdMiddleware } from '../request-id';
import * as sentry from './sentry';

/** eng-qualidade-04 / contrato 7: erros em português com código de rastreio. */
describe('AllExceptionsFilter', () => {
  const filter = new AllExceptionsFilter();

  const run = (exception: unknown, reqOver: Record<string, any> = {}) => {
    const headers: Record<string, string> = {};
    const res: any = {
      headersSent: false,
      setHeader: jest.fn((key: string, value: string) => (headers[key] = value)),
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const req: any = { method: 'GET', path: '/api/v1/x', url: '/api/v1/x?busca=maria', headers: {}, ...reqOver };
    const host: any = {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    };
    filter.catch(exception, host);
    return { status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0], headers, req };
  };

  beforeEach(() => jest.spyOn((filter as any).logger, 'error').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('todo erro leva requestId no corpo e X-Request-Id no cabeçalho (o mesmo)', () => {
    const { body, headers, status } = run(new BadRequestException('Informe o motivo da retificação'));
    expect(status).toBe(400);
    expect(body.requestId).toMatch(/^[0-9a-f]{12}$/);
    expect(headers['X-Request-Id']).toBe(body.requestId);
    // mensagem própria em português fica como está
    expect(body.message).toBe('Informe o motivo da retificação');
  });

  it('repassa o X-Request-Id do cliente quando é seguro', () => {
    const { body } = run(new NotFoundException(), { headers: { 'x-request-id': 'app-1234abcd' } });
    expect(body.requestId).toBe('app-1234abcd');
    const evil = run(new NotFoundException(), { headers: { 'x-request-id': '<script>' } });
    expect(evil.body.requestId).toMatch(/^[0-9a-f]{12}$/);
  });

  it('traduz as mensagens padrão (401, 403, 404 de rota, 429)', () => {
    expect(run(new UnauthorizedException()).body.message).toBe(ERROR_MESSAGES[401]);
    expect(run(new ForbiddenException()).body.message).toBe(ERROR_MESSAGES[403]);
    expect(run(new ForbiddenException('Forbidden resource')).body.message).toBe(ERROR_MESSAGES[403]);
    expect(run(new NotFoundException('Cannot GET /api/v1/nada')).body.message).toBe(ERROR_MESSAGES[404]);
    expect(run(new ThrottlerException()).body.message).toBe(ERROR_MESSAGES[429]);
    expect(run(new HttpException('Too Many Requests', HttpStatus.TOO_MANY_REQUESTS)).body.message).toBe(ERROR_MESSAGES[429]);
  });

  it('mensagens próprias e respostas estruturadas (code, retryAfter...) não são apagadas', () => {
    const { body } = run(
      new ForbiddenException({ statusCode: 403, code: 'PLAN_REQUIRED', feature: 'catechesis', message: 'Recurso do plano pago' }),
    );
    expect(body).toMatchObject({ statusCode: 403, code: 'PLAN_REQUIRED', feature: 'catechesis', message: 'Recurso do plano pago' });
    expect(body.requestId).toBeTruthy();

    const throttled = run(new HttpException({ statusCode: 429, message: 'Aguarde 30 s', retryAfter: 30 }, 429));
    expect(throttled.body).toMatchObject({ retryAfter: 30, message: 'Aguarde 30 s' });

    const sessao = run(new UnauthorizedException('Sessão encerrada — entre novamente'));
    expect(sessao.body.message).toBe('Sessão encerrada — entre novamente');
  });

  it('lista de validação: message vira texto unido por "; " e a lista segue em messages', () => {
    const { body } = run(new BadRequestException(['nome é obrigatório.', 'e-mail inválido', 'e-mail inválido']));
    expect(body.message).toBe('nome é obrigatório; e-mail inválido');
    expect(body.messages).toEqual(['nome é obrigatório.', 'e-mail inválido', 'e-mail inválido']);
    expect(body.error).toBe('Bad Request');
    expect(run(new BadRequestException(['Informe o motivo.'])).body.message).toBe('Informe o motivo.');
    expect(run(new BadRequestException([])).body.message).toBe('Requisição inválida.');
  });

  it('traduz as mensagens padrão do class-validator e preserva as próprias na mesma lista', () => {
    const { body } = run(
      new BadRequestException([
        'property foo should not exist',
        'newPassword must be longer than or equal to 8 characters',
        'email must be an email',
        'role must be one of the following values: FAITHFUL, PARISH_ADMIN',
        'nome é obrigatório',
      ]),
    );
    expect(body.messages).toEqual([
      'Campo não permitido: foo',
      'O campo newPassword precisa ter pelo menos 8 caracteres',
      'O campo email precisa ser um e-mail válido',
      'O campo role tem um valor inválido',
      'nome é obrigatório',
    ]);
  });

  it('upload acima do limite (multer) e corpo comprimido saem em português', () => {
    expect(run(new HttpException('File too large', HttpStatus.PAYLOAD_TOO_LARGE)).body.message).toBe(
      'O arquivo passa do tamanho permitido. Escolha um arquivo menor.',
    );
    expect(run(new HttpException('request entity too large', HttpStatus.PAYLOAD_TOO_LARGE)).body.message).toBe(
      'Conteúdo grande demais.',
    );
    expect(
      run(new HttpException('unsupported content encoding "gzip"', HttpStatus.UNSUPPORTED_MEDIA_TYPE)).body.message,
    ).toBe('Formato de envio não aceito.');
  });

  it('corpo acima de 2 MB e corpo comprimido (body-parser, sem HttpException) → 413/415 em português, não 500', () => {
    const capture = jest.spyOn(sentry, 'captureServerError').mockImplementation(() => undefined);
    const tooLarge = Object.assign(new Error('request entity too large'), { status: 413, statusCode: 413, expose: true, type: 'entity.too.large' });
    expect(run(tooLarge)).toMatchObject({ status: 413, body: { statusCode: 413, message: 'Conteúdo grande demais.' } });
    const encoded = Object.assign(new Error('unsupported content encoding "gzip"'), { status: 415, expose: true });
    expect(run(encoded)).toMatchObject({ status: 415, body: { message: 'Formato de envio não aceito.' } });
    expect(capture).not.toHaveBeenCalled();
  });

  it('JSON malformado e endereço com % inválido saem em português', () => {
    expect(run(new BadRequestException('Expected property name or \'}\' in JSON at position 1')).body.message).toBe(
      'Dados inválidos na requisição.',
    );
    expect(run(new BadRequestException("Failed to decode param '%FF'")).body.message).toBe('Endereço inválido na requisição.');
  });

  it('conflitos conhecidos do Prisma → 404/409 sem a mensagem original; desconhecido continua 500', () => {
    const capture = jest.spyOn(sentry, 'captureServerError').mockImplementation(() => undefined);
    jest.spyOn((filter as any).logger, 'warn').mockImplementation(() => undefined);
    const prismaError = (code: string) =>
      new Prisma.PrismaClientKnownRequestError('Invalid `prisma.member.delete()` ... maria@x.com', { code, clientVersion: '6.18.0' });

    const gone = run(prismaError('P2025'));
    expect(gone).toMatchObject({ status: 404, body: { message: 'Registro não encontrado (pode ter sido removido).' } });
    expect(run(prismaError('P2002'))).toMatchObject({ status: 409, body: { message: 'Já existe um registro com esses dados.' } });
    expect(run(prismaError('P2003')).status).toBe(409);
    expect(JSON.stringify(gone.body)).not.toContain('maria@x.com');
    expect(capture).not.toHaveBeenCalled();
    expect((filter as any).logger.error).not.toHaveBeenCalled();

    expect(run(prismaError('P1001')).status).toBe(500);
  });

  it('erro inesperado → 500 genérico com o código; log sem query nem dado pessoal; Sentry com as tags', () => {
    const capture = jest.spyOn(sentry, 'captureServerError').mockImplementation(() => undefined);
    const error = Object.assign(new Error('Invalid `prisma.user.findUnique()` where: { email: "maria@x.com" }'), {
      name: 'PrismaClientValidationError',
    });
    const { status, body } = run(error, { method: 'POST', baseUrl: '', route: { path: '/api/v1/users/:id' } });

    expect(status).toBe(500);
    expect(body.message).toBe(internalErrorMessage(body.requestId));
    expect(body.message).toContain('Erro interno. Se persistir, informe o código');
    const logged = ((filter as any).logger.error as jest.Mock).mock.calls[0][0] as string;
    expect(logged).toContain(body.requestId);
    expect(logged).toContain('POST /api/v1/users/:id');
    expect(logged).not.toContain('maria@x.com');
    expect(logged).not.toContain('busca=');
    expect(capture).toHaveBeenCalledWith(error, expect.objectContaining({ requestId: body.requestId, method: 'POST', status: 500 }));
  });

  it('5xx com mensagem própria em português fica; o padrão vira a genérica', () => {
    jest.spyOn(sentry, 'captureServerError').mockImplementation(() => undefined);
    expect(run(new ServiceUnavailableException('Envio de SMS indisponível no momento')).body.message).toBe(
      'Envio de SMS indisponível no momento',
    );
    const generic = run(new ServiceUnavailableException());
    expect(generic.body.message).toBe(internalErrorMessage(generic.body.requestId));
  });

  it('4xx não vai ao Sentry nem ao log de erro', () => {
    const capture = jest.spyOn(sentry, 'captureServerError').mockImplementation(() => undefined);
    run(new ForbiddenException());
    expect(capture).not.toHaveBeenCalled();
    expect((filter as any).logger.error).not.toHaveBeenCalled();
  });
});

describe('request id', () => {
  it('gera 12 hex; aceita do cliente só valor curto e seguro', () => {
    expect(generateRequestId()).toMatch(/^[0-9a-f]{12}$/);
    expect(pickRequestId('abc-123_XYZ')).toBe('abc-123_XYZ');
    expect(pickRequestId('a b')).toMatch(/^[0-9a-f]{12}$/);
    expect(pickRequestId('x'.repeat(65))).toMatch(/^[0-9a-f]{12}$/);
    expect(pickRequestId(undefined)).toMatch(/^[0-9a-f]{12}$/);
  });

  it('middleware publica o cabeçalho e o filtro reaproveita o mesmo id', () => {
    const req: any = { headers: {} };
    const res: any = { headersSent: false, setHeader: jest.fn() };
    const next = jest.fn();
    requestIdMiddleware(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('X-Request-Id', req.requestId);
    expect(ensureRequestId(req, res)).toBe(req.requestId);
    expect(res.setHeader).toHaveBeenCalledTimes(1);
  });
});
