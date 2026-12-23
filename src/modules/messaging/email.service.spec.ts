import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { EmailService } from './email.service';

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));

describe('EmailService.trySend', () => {
  const sendMail = jest.fn();
  const env: Record<string, string> = { SMTP_HOST: 'smtp.teste.local', SMTP_PORT: '587' };
  const config = { get: (key: string) => env[key] } as unknown as ConfigService;

  beforeEach(() => {
    sendMail.mockReset().mockResolvedValue({});
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
  });

  it('não envia para o e-mail técnico de conta só com celular e devolve false (WACE-11)', async () => {
    const service = new EmailService(config);

    await expect(service.trySend('tel-5542999990000@sem-email.parish.invalid', 'Código', 'texto')).resolves.toBe(false);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('envia para e-mail real', async () => {
    const service = new EmailService(config);

    await expect(service.trySend('pessoa@exemplo.com', 'Código', 'texto')).resolves.toBe(true);
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: 'pessoa@exemplo.com', subject: 'Código' }));
  });

  it('falha do servidor SMTP devolve false sem lançar', async () => {
    sendMail.mockRejectedValue(new Error('recusado'));
    const service = new EmailService(config);

    await expect(service.trySend('pessoa@exemplo.com', 'Código', 'texto')).resolves.toBe(false);
  });

  it('o log da falha não traz o endereço que o servidor SMTP repete na mensagem (BCON-10)', async () => {
    sendMail.mockRejectedValue(
      Object.assign(new Error('Recipient address rejected: <pessoa@exemplo.com>'), { code: 'EENVELOPE', responseCode: 550 }),
    );
    const service = new EmailService(config);
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

    await expect(service.trySend('pessoa@exemplo.com', 'Código', 'texto')).resolves.toBe(false);
    const line = String(warn.mock.calls[0][0]);
    expect(line).not.toContain('pessoa@exemplo.com');
    expect(line).toContain('[e-mail]');
    expect(line).toContain('código EENVELOPE/550');
  });
});
