import { PrismaClient, UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';

// Trava de produção (achado B55): contra o banco do Railway só com CONFIRM_PROD=sim
const { assertNotProduction } = require('../prisma/lib/prod-guard.cjs');
assertNotProduction('create-system-admin');
// Senha de SEED_ADMIN_PASSWORD ou aleatória (INFR-02): nunca fixa no código
const { seedPassword, describeSeedPassword } = require('../prisma/lib/seed-password.cjs');

const prisma = new PrismaClient();

async function createSystemAdmin() {
  try {
    const email = 'system@parish.app';
    const initial = seedPassword();
    const name = 'Administrador do Sistema';

    // Verificar se o usuário já existe
    const existingUser = await prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      console.log('❌ Usuário SYSTEM_ADMIN já existe!');
      console.log(`Email: ${email}`);
      console.log(`Role: ${existingUser.role}`);
      return;
    }

    // Hash da senha
    const hashedPassword = await bcrypt.hash(initial.password, 10);

    // Criar usuário SYSTEM_ADMIN
    const systemAdmin = await prisma.user.create({
      data: {
        email,
        password: hashedPassword,
        name,
        role: UserRole.SYSTEM_ADMIN,
        isActive: true,
        forcePasswordChange: true,
      },
    });

    console.log('✅ Usuário SYSTEM_ADMIN criado com sucesso!');
    console.log('');
    console.log('📧 Email:', email);
    console.log('🔑 Senha:', describeSeedPassword(initial));
    console.log('👤 Nome:', name);
    console.log('🎭 Role:', systemAdmin.role);
    console.log('');
    console.log('⚠️  IMPORTANTE: a troca de senha é pedida no primeiro login.');
    console.log('⚠️  Este usuário tem acesso TOTAL ao sistema!');
  } catch (error) {
    console.error('❌ Erro ao criar SYSTEM_ADMIN:', error);
  } finally {
    await prisma.$disconnect();
  }
}

createSystemAdmin();

