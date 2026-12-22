import { PrismaClient, UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';

// Trava de produção (achado B55): contra o banco do Railway só com CONFIRM_PROD=sim
const { assertNotProduction } = require('./lib/prod-guard.cjs');
assertNotProduction('seed');
// Senha de SEED_ADMIN_PASSWORD ou aleatória (INFR-02): nunca fixa no código
const { seedPassword, describeSeedPassword } = require('./lib/seed-password.cjs');

const prisma = new PrismaClient();

async function main() {
  console.log('🌱 Iniciando seed do banco de dados...');

  // Verificar se já existe um SYSTEM_ADMIN
  const existingAdmin = await prisma.user.findFirst({
    where: { role: UserRole.SYSTEM_ADMIN },
  });

  if (existingAdmin) {
    console.log('⚠️  SYSTEM_ADMIN já existe. Pulando criação...');
    console.log(`   Email: ${existingAdmin.email}`);
    return;
  }

  // Criar SYSTEM_ADMIN
  const initial = seedPassword();
  const hashedPassword = await bcrypt.hash(initial.password, 10);

  const systemAdmin = await prisma.user.create({
    data: {
      name: 'Administrador do Sistema',
      email: 'system@parish.app',
      password: hashedPassword,
      phone: '+55 11 99999-9999',
      role: UserRole.SYSTEM_ADMIN,
      isActive: true,
      forcePasswordChange: true, // troca obrigatória no primeiro acesso
    },
  });

  console.log('✅ SYSTEM_ADMIN criado com sucesso!');
  console.log('');
  console.log('📋 Credenciais:');
  console.log(`   ID: ${systemAdmin.id}`);
  console.log(`   Nome: ${systemAdmin.name}`);
  console.log(`   Email: ${systemAdmin.email}`);
  console.log(`   Senha: ${describeSeedPassword(initial)}`);
  console.log('');
  console.log('⚠️  IMPORTANTE: a troca de senha é pedida no primeiro login.');
}

main()
  .catch((e) => {
    console.error('❌ Erro ao executar seed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
