import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import { CommunityPlanStatus, PrismaClient, TransactionType, UserRole } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PILOT_EVENT_ACTION } from '../src/modules/jobs/plan-lifecycle-rules';

/**
 * E2E do bloqueio por plano com PLAN_ENFORCEMENT=on (modelo de lançamento):
 * comunidade grátis não cria recurso pago (403 PLAN_REQUIRED); comunidade do
 * piloto e comunidade com plano ativo passam; o que é dinheiro já lançado
 * (estorno, conciliação do dízimo — `@SkipPlanCheck`) e o webhook do provedor
 * seguem abertos sem plano.
 *
 * O modo `on` vale só nesta suíte: as demais criam recurso pago em comunidade
 * sem plano e rodam com o padrão (`log`).
 *
 * DATABASE_URL=postgresql://parish:parish123@localhost:5432/parish_e2e npx jest --config ./test/jest-e2e.json plano
 */
describe('Plano — bloqueio dos recursos pagos com PLAN_ENFORCEMENT=on (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  const previousEnforcement = process.env.PLAN_ENFORCEMENT;

  const PASSWORD = 'SenhaForte@123';
  const userIds: string[] = [];
  const parishIds: string[] = [];
  let dioceseId: string;
  let freeParishId: string;
  let freeCommunityId: string;
  let pilotCommunityId: string;
  let paidCommunityId: string;

  let tokenFreeFaithful: string;
  let tokenPilotFaithful: string;
  let tokenPaidFaithful: string;
  let tokenFreeAdmin: string;

  const address = { address: 'Rua 1', city: 'Ponta Grossa', state: 'PR', zipCode: '84000-000' };

  async function login(email: string): Promise<string> {
    const res = await request(app.getHttpServer()).post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    return res.body.accessToken;
  }

  async function parishWithCommunity(name: string) {
    const parish = await prisma.parish.create({ data: { name: `Paróquia ${name}`, ...address, dioceseId } });
    parishIds.push(parish.id);
    const community = await prisma.community.create({
      data: { name: `Comunidade ${name}`, ...address, parishId: parish.id },
    });
    return { parishId: parish.id, communityId: community.id };
  }

  async function faithful(email: string, communityId: string, hashed: string) {
    const user = await prisma.user.create({
      data: { email, password: hashed, name: email, role: UserRole.FAITHFUL, communityId },
    });
    userIds.push(user.id);
    await prisma.member.create({ data: { fullName: email, communityId, userId: user.id, status: 'ACTIVE' } });
  }

  function prayerRequest(token: string, communityId: string) {
    return request(app.getHttpServer())
      .post('/prayer-requests')
      .set('Authorization', `Bearer ${token}`)
      .send({ communityId, title: 'Pedido', description: 'Pela saúde da família', category: 'HEALTH' });
  }

  beforeAll(async () => {
    // Antes de criar o app: o PlanAccessService lê o modo a cada requisição
    process.env.PLAN_ENFORCEMENT = 'on';
    prisma = new PrismaClient();

    await prisma.auditLog.deleteMany();
    await prisma.refreshToken.deleteMany();
    await prisma.prayerRequest.deleteMany();
    await prisma.member.deleteMany();
    await prisma.user.deleteMany();
    await prisma.community.deleteMany();
    await prisma.parish.deleteMany();
    await prisma.diocese.deleteMany();

    const diocese = await prisma.diocese.create({ data: { name: 'Diocese Plano', ...address } });
    dioceseId = diocese.id;

    const free = await parishWithCommunity('Grátis');
    freeParishId = free.parishId;
    freeCommunityId = free.communityId;

    // Piloto: acesso total pelo DADO (evento de plano), nunca pelo nome
    const pilot = await parishWithCommunity('Piloto');
    pilotCommunityId = pilot.communityId;
    await prisma.communityPlanEvent.create({ data: { communityId: pilotCommunityId, action: PILOT_EVENT_ACTION } });

    const paid = await parishWithCommunity('Assinante');
    paidCommunityId = paid.communityId;
    await prisma.communityPlan.create({
      data: {
        communityId: paidCommunityId,
        status: CommunityPlanStatus.ACTIVE,
        currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    });

    const hashed = await bcrypt.hash(PASSWORD, 10);
    await faithful('plano.fiel.gratis@test.com', freeCommunityId, hashed);
    await faithful('plano.fiel.piloto@test.com', pilotCommunityId, hashed);
    await faithful('plano.fiel.assinante@test.com', paidCommunityId, hashed);
    const admin = await prisma.user.create({
      data: {
        email: 'plano.secretaria.gratis@test.com',
        password: hashed,
        name: 'Secretaria Grátis',
        role: UserRole.PARISH_ADMIN,
        dioceseId,
        parishId: freeParishId,
        communityId: freeCommunityId,
      },
    });
    userIds.push(admin.id);

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    tokenFreeFaithful = await login('plano.fiel.gratis@test.com');
    tokenPilotFaithful = await login('plano.fiel.piloto@test.com');
    tokenPaidFaithful = await login('plano.fiel.assinante@test.com');
    tokenFreeAdmin = await login('plano.secretaria.gratis@test.com');
  }, 60000);

  afterAll(async () => {
    if (previousEnforcement === undefined) delete process.env.PLAN_ENFORCEMENT;
    else process.env.PLAN_ENFORCEMENT = previousEnforcement;

    if (prisma) {
      await prisma.financialTransaction.deleteMany({ where: { parishId: { in: parishIds } } });
      await prisma.prayerRequest.deleteMany({ where: { community: { parishId: { in: parishIds } } } });
      await prisma.member.deleteMany({ where: { community: { parishId: { in: parishIds } } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      await prisma.community.deleteMany({ where: { parishId: { in: parishIds } } });
      await prisma.parish.deleteMany({ where: { id: { in: parishIds } } });
      if (dioceseId) await prisma.diocese.deleteMany({ where: { id: dioceseId } });
    }
    await app?.close();
    await prisma?.$disconnect();
  });

  describe('criar recurso pago', () => {
    it('comunidade grátis → 403 PLAN_REQUIRED, com o recurso e a comunidade', async () => {
      const res = await prayerRequest(tokenFreeFaithful, freeCommunityId).expect(403);
      expect(res.body).toMatchObject({
        code: 'PLAN_REQUIRED',
        feature: 'prayer-requests',
        communityId: freeCommunityId,
      });
      expect(res.body.requestId).toBeTruthy();
      expect(await prisma.prayerRequest.count({ where: { communityId: freeCommunityId } })).toBe(0);
    });

    it('secretaria da paróquia grátis não lança no Financeiro → 403 PLAN_REQUIRED', async () => {
      const res = await request(app.getHttpServer())
        .post('/finance/transactions')
        .set('Authorization', `Bearer ${tokenFreeAdmin}`)
        .send({ type: 'INCOME', category: 'Oferta', amount: 50, date: '2026-12-01', communityId: freeCommunityId })
        .expect(403);
      expect(res.body).toMatchObject({ code: 'PLAN_REQUIRED', feature: 'finance' });
    });

    it('comunidade do piloto (acesso total pelo dado) → 201', async () => {
      const res = await prayerRequest(tokenPilotFaithful, pilotCommunityId).expect(201);
      expect(res.body.communityId).toBe(pilotCommunityId);
    });

    it('comunidade com plano ativo → 201', async () => {
      const res = await prayerRequest(tokenPaidFaithful, paidCommunityId).expect(201);
      expect(res.body.communityId).toBe(paidCommunityId);
    });
  });

  describe('dinheiro já lançado segue aberto sem plano (@SkipPlanCheck)', () => {
    it('estorno de lançamento manual na comunidade grátis → 201', async () => {
      const original = await prisma.financialTransaction.create({
        data: {
          type: TransactionType.INCOME,
          category: 'Oferta',
          amount: 50,
          date: new Date(),
          communityId: freeCommunityId,
          parishId: freeParishId,
          dioceseId,
        },
      });
      const res = await request(app.getHttpServer())
        .post(`/finance/transactions/${original.id}/reverse`)
        .set('Authorization', `Bearer ${tokenFreeAdmin}`)
        .send({ reason: 'Valor digitado errado' })
        .expect(201);
      expect(res.body).toMatchObject({ reversalOfId: original.id, type: 'EXPENSE', amount: 50 });
    });

    it('conciliação do dízimo (lista de contribuições) na paróquia grátis → 200', async () => {
      const res = await request(app.getHttpServer())
        .get('/tithe/intents')
        .set('Authorization', `Bearer ${tokenFreeAdmin}`)
        .expect(200);
      expect(Array.isArray(res.body)).toBe(true);
    });

    it('webhook do provedor não passa pelo bloqueio de plano (responde pela configuração da paróquia)', async () => {
      // Paróquia grátis sem provedor configurado: 404 do próprio webhook, nunca PLAN_REQUIRED
      const res = await request(app.getHttpServer())
        .post(`/tithe/webhooks/asaas/${freeParishId}`)
        .send({ event: 'PAYMENT_RECEIVED' })
        .expect(404);
      expect(res.body.code).not.toBe('PLAN_REQUIRED');
    });
  });
});
