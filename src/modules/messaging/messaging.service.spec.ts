import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { MessagingService } from './messaging.service';

describe('MessagingService', () => {
  const buildService = async (config: Record<string, string | undefined>) => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MessagingService,
        {
          provide: ConfigService,
          useValue: { get: jest.fn((key: string) => config[key]) },
        },
      ],
    }).compile();

    return module.get<MessagingService>(MessagingService);
  };

  describe('normalizePhone', () => {
    let service: MessagingService;

    beforeEach(async () => {
      service = await buildService({});
    });

    it('normaliza celular com DDD para E.164', () => {
      expect(service.normalizePhone('(41) 99999-8888')).toBe('+5541999998888');
    });

    it('normaliza fixo com DDD para E.164', () => {
      expect(service.normalizePhone('4133334444')).toBe('+554133334444');
    });

    it('mantem numero que ja tem codigo do pais', () => {
      expect(service.normalizePhone('+55 41 99999-8888')).toBe('+5541999998888');
    });

    it('retorna null para numero invalido (sem lancar exception)', () => {
      expect(service.normalizePhone('123')).toBeNull();
    });
  });

  describe('sem Twilio configurado', () => {
    let service: MessagingService;

    beforeEach(async () => {
      service = await buildService({});
    });

    it('smsConfigured e false', () => {
      expect(service.smsConfigured).toBe(false);
    });

    it('sendSms nao lanca (fallback de desenvolvimento loga o conteudo)', async () => {
      await expect(service.sendSms('+5541999998888', 'teste')).resolves.toBeUndefined();
    });

    it('trySendSms retorna false', async () => {
      await expect(service.trySendSms('+5541999998888', 'teste')).resolves.toBe(false);
    });
  });

  describe('com Twilio configurado', () => {
    it('smsConfigured e true quando ha credenciais e numero de origem', async () => {
      const service = await buildService({
        TWILIO_ACCOUNT_SID: 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
        TWILIO_AUTH_TOKEN: 'token',
        TWILIO_PHONE_NUMBER: '+15550000000',
      });

      expect(service.smsConfigured).toBe(true);
    });

    it('smsConfigured e false sem numero de origem', async () => {
      const service = await buildService({
        TWILIO_ACCOUNT_SID: 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
        TWILIO_AUTH_TOKEN: 'token',
      });

      expect(service.smsConfigured).toBe(false);
    });
  });

  describe('sendSms com Twilio (BAUT-08)', () => {
    const configured = {
      TWILIO_ACCOUNT_SID: 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      TWILIO_AUTH_TOKEN: 'token',
      TWILIO_PHONE_NUMBER: '+15550000000',
    };
    const withClient = async (config: Record<string, string | undefined>, create: jest.Mock) => {
      const service = await buildService(config);
      (service as any).twilioClient = { messages: { create } };
      jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
      return service;
    };

    it('número inválido ou fixo (21211/21614) vira 400 em português', async () => {
      const service = await withClient(configured, jest.fn().mockRejectedValue(Object.assign(new Error('Invalid To'), { code: 21614 })));
      await expect(service.sendSms('+554133334444', 'código')).rejects.toMatchObject({
        status: 400,
        message: 'Não foi possível enviar o SMS para este número. Confira o DDD e o número.',
      });
    });

    it('outra falha do Twilio vira 503 (não "Erro interno")', async () => {
      const service = await withClient(configured, jest.fn().mockRejectedValue(Object.assign(new Error('saldo'), { code: 20003 })));
      await expect(service.sendSms('+5541999998888', 'código')).rejects.toMatchObject({ status: 503 });
    });

    it('teto diário (SMS_DAILY_LIMIT) recusa com 503 sem chamar o Twilio', async () => {
      const create = jest.fn().mockResolvedValue({});
      const service = await withClient({ ...configured, SMS_DAILY_LIMIT: '2' }, create);
      await service.sendSms('+5541999998881', 'a');
      await service.sendSms('+5541999998882', 'b');
      await expect(service.sendSms('+5541999998883', 'c')).rejects.toMatchObject({ status: 503 });
      expect(create).toHaveBeenCalledTimes(2);
    });
  });
});
