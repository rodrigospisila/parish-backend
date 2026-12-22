# Parish Backend

Backend API do sistema Parish - Plataforma de gestão para dioceses, paróquias e comunidades católicas.

## 📋 Visão Geral

Este repositório contém o código-fonte da API backend do sistema Parish. A API é responsável por toda a lógica de negócio, gestão de dados, autenticação e comunicação com o aplicativo mobile e a interface web.

## 🚀 Tecnologias

- **Framework**: [NestJS](https://nestjs.com/) (v11.x)
- **Linguagem**: TypeScript
- **Banco de Dados**: [PostgreSQL](https://www.postgresql.org/) (18 em produção no Railway; 17 no docker-compose de desenvolvimento)
- **ORM**: [Prisma](https://www.prisma.io/) (v6.x)
- **Runtime**: [Node.js](https://nodejs.org/) 22.x (o mesmo do `Dockerfile` e do CI)
- **Jobs agendados**: [`@nestjs/schedule`](https://docs.nestjs.com/techniques/task-scheduling) (crons de lembrete de escala)
- **Mensageria**: SMS via [Twilio](https://www.twilio.com/) (OTP e fallback de notificações); push via Expo
- **Autenticação**: JWT (JSON Web Tokens) + RBAC hierárquico
- **PDF**: `pdfkit` (exportação de escalas)
- **Documentação da API**: Swagger (OpenAPI)

> **Sem Redis/filas:** o agendamento usa `@nestjs/schedule` (cron no próprio processo) e os
> envios de push passam por uma fila no banco (outbox). O Redis do docker-compose não é usado
> pelo código.

## 📁 Estrutura do Projeto

```
src/
├── modules/            # Módulos da aplicação
│   ├── auth/          # Autenticação e autorização (JWT, RBAC)
│   ├── users/         # Gestão de usuários
│   ├── dioceses/      # Gestão de dioceses
│   ├── parishes/      # Gestão de paróquias
│   ├── communities/   # Gestão de comunidades
│   ├── members/       # Cadastro de fiéis (com LGPD)
│   ├── liturgy/       # Liturgia diária (integração CNBB)
│   ├── mass-schedules/ # Horários de missa
│   └── news/          # Avisos paroquiais e notícias
├── common/            # Componentes reutilizáveis
│   ├── decorators/
│   ├── guards/
│   ├── interceptors/
│   ├── filters/
│   └── pipes/
├── config/            # Configurações
├── database/          # Prisma (migrations e seeds)
└── main.ts            # Ponto de entrada
```

## ✅ Módulos Implementados (Fase 1)

### Autenticação e Autorização
- ✅ Login com email/senha
- ✅ Registro de usuários
- ✅ Refresh token
- ✅ Logout
- ✅ RBAC com 7 perfis de acesso:
  - SYSTEM_ADMIN
  - DIOCESAN_ADMIN
  - PARISH_ADMIN
  - COMMUNITY_COORDINATOR
  - PASTORAL_COORDINATOR
  - VOLUNTEER
  - FAITHFUL

### Estrutura Eclesial
- ✅ CRUD de Dioceses
- ✅ CRUD de Paróquias
- ✅ CRUD de Comunidades

### Membros e Fiéis
- ✅ CRUD completo de membros
- ✅ Conformidade LGPD:
  - Termo de consentimento
  - Exportação de dados
  - Direito ao esquecimento (anonimização)
- ✅ Busca por nome
- ✅ Histórico sacramental
- ✅ Vínculo com pastorais

### Liturgia Diária
- ✅ Integração com API da CNBB
- ✅ Cache de 24 horas
- ✅ Fallback local
- ✅ Endpoint para liturgia do dia
- ✅ Endpoint para liturgia por data

### Horários de Missa
- ✅ CRUD de horários regulares
- ✅ Horários especiais (festas, solenidades)
- ✅ Filtro por dia da semana
- ✅ Filtro por tipo (Missa, Confissão, Adoração, Terço)

### Avisos Paroquiais e Notícias
- ✅ CRUD completo
- ✅ Categorização
- ✅ Avisos urgentes
- ✅ Filtros por categoria e comunidade
- ✅ Listagem de notícias recentes

## 🛠️ Como Começar

### Pré-requisitos

- Node.js 22.x
- Docker e Docker Compose (para PostgreSQL, Redis e MailHog)
- Git
- npm (gerenciador de pacotes do projeto — o `package-lock.json` é o único lockfile; não use pnpm/yarn)

### Instalação

1. **Clone o repositório:**
   ```bash
   git clone https://github.com/rodrigospisila/parish-backend.git
   cd parish-backend
   ```

2. **Instale as dependências:**
   ```bash
   npm ci
   ```

3. **Configure as variáveis de ambiente:**
   - Copie o arquivo `.env.example` para `.env`
   - Ajuste as variáveis conforme necessário

4. **Inicie o ambiente de desenvolvimento com Docker:**
   ```bash
   docker compose up -d
   ```

   Isso iniciará:
   - PostgreSQL na porta `5432`
   - Redis na porta `6379`
   - MailHog na porta `8025` (interface web) e `1025` (SMTP)

5. **Gere o Prisma Client:**
   ```bash
   npx prisma generate
   ```

6. **Aplique as migrations do banco de dados:**
   ```bash
   npx prisma migrate deploy
   ```
   (`migrate dev` criaria uma migration nova; as migrations são escritas à mão — ver
   `docs/MIGRATIONS.md`.)

7. **Inicie a aplicação em modo de desenvolvimento:**
   ```bash
   npm run start:dev
   ```

A API estará disponível em `http://localhost:3000`.

## 🛑 Scripts contra o banco de produção

Todo script de `prisma/` e `scripts/` que grava ou apaga dados passa pela trava
`prisma/lib/prod-guard.cjs`. Quando o `DATABASE_URL` aponta para produção (host
terminando em `rlwy.net`, `railway.app` ou `railway.internal`, ou listado em
`PROD_DB_HOSTS`), o script recusa e sai com código 1, a menos que rode com
`CONFIRM_PROD=sim` no ambiente. O reset (`npm run db:reset`) nunca roda em produção,
nem com a confirmação. Modo de simulação (dry-run) não é bloqueado.

Escrita em massa em produção só com ordem explícita. Migrations seguem a regra
expandir → código → contrair (ver `docs/MIGRATIONS.md`).

## 📊 Schema do Banco de Dados

O schema do Prisma inclui as seguintes entidades principais:

### Estrutura Eclesial
- **Diocese**: Dioceses católicas
- **Parish**: Paróquias vinculadas a dioceses
- **Community**: Comunidades (matriz/capelas) vinculadas a paróquias
- **Pastoral**: Pastorais, ministérios e movimentos

### Usuários e Membros
- **User**: Usuários do sistema com diferentes perfis (RBAC)
- **Member**: Fiéis e membros cadastrados
- **Sacrament**: Histórico sacramental dos membros

### Eventos e Escalas
- **Event**: Eventos litúrgicos e pastorais
- **Schedule**: Escalas de serviço
- **ScheduleAssignment**: Atribuições de voluntários em escalas
- **MassSchedule**: Horários regulares de missa

### Conteúdo Espiritual
- **MassIntention**: Intenções de missa
- **PrayerRequest**: Pedidos de oração
- **News**: Avisos e notícias paroquiais

### Financeiro e Notificações
- **FinancialTransaction**: lançamentos do módulo Financeiro (entradas e saídas da paróquia e das
  comunidades); o Dízimo tem modelos próprios (contribuições, campanhas, provedores de pagamento).
- **Notification**: Notificações push (Expo), com fallback SMS e opt-out (LGPD)
- **AuditLog**: trilha de auditoria (quem acessou/alterou dados sensíveis)
- **Consent**: consentimentos granulares LGPD (tratamento, imagem, comunicações)
- **PasswordResetToken**: recuperação de senha por autoatendimento

## 🔐 Perfis de Acesso (RBAC)

O sistema implementa controle de acesso baseado em funções:

1. **SYSTEM_ADMIN**: a plataforma (planos, reivindicações, leads, território)
2. **DIOCESAN_ADMIN**: Acesso total à diocese e paróquias subordinadas
3. **PARISH_ADMIN**: Acesso total à paróquia e comunidades subordinadas
4. **COMMUNITY_COORDINATOR**: Gestão de uma comunidade específica
5. **PASTORAL_COORDINATOR**: Gestão das pastorais/ministérios que coordena
6. **VOLUNTEER**: Acesso às escalas e eventos em que está envolvido
7. **FAITHFUL**: o fiel (app): horários, liturgia, escalas próprias, catequese dos filhos, dízimo

## 📖 Documentação da API

Após iniciar a aplicação, a documentação interativa da API (Swagger) estará disponível em:

```
http://localhost:3000/api
```

### Principais Endpoints

#### Autenticação
- `POST /api/v1/auth/register` - Registro de usuário
- `POST /api/v1/auth/login` - Login
- `POST /api/v1/auth/refresh` - Renovar token
- `POST /api/v1/auth/logout` - Logout

#### Dioceses, Paróquias e Comunidades
- `GET /api/v1/dioceses` - Listar dioceses
- `GET /api/v1/parishes` - Listar paróquias
- `GET /api/v1/communities` - Listar comunidades

#### Membros
- `GET /api/v1/members` - Listar membros
- `POST /api/v1/members` - Criar membro
- `GET /api/v1/members/:id/export` - Exportar dados (LGPD)
- `POST /api/v1/members/:id/anonymize` - Anonimizar (LGPD)

#### Liturgia
- `GET /api/v1/liturgy/today` - Liturgia do dia
- `GET /api/v1/liturgy/:date` - Liturgia por data (YYYY-MM-DD)

#### Horários de Missa
- `GET /api/v1/mass-schedules` - Listar horários
- `GET /api/v1/mass-schedules/day/:dayOfWeek` - Horários por dia da semana
- `GET /api/v1/mass-schedules/special` - Horários especiais

#### Notícias
- `GET /api/v1/news` - Listar notícias
- `GET /api/v1/news/recent` - Notícias recentes
- `GET /api/v1/news/urgent` - Avisos urgentes

## 🧪 Testes

- **Testes Unitários**: `npm run test`
- **Testes de Integração**: `npm run test:e2e`
- **Cobertura de Testes**: `npm run test:cov`

## 🗄️ Prisma Studio

Para visualizar e editar os dados do banco de dados com uma interface gráfica:

```bash
npx prisma studio
```

Acesse em `http://localhost:5555`.

## 🔄 Migrations

### Criar uma nova migration
Escrita à mão em `prisma/migrations/<AAAAMMDDHHMMSS>_<nome>/migration.sql`, só com mudanças
aditivas (expandir → código → contrair) — ver `docs/MIGRATIONS.md`.

### Aplicar migrations em produção
```bash
npx prisma migrate deploy
```

### Resetar o banco de dados (SÓ o banco local)
```bash
npm run db:reset
```
O script recusa banco de produção. **Nunca** rode `npx prisma migrate reset` fora do banco
local: ele apaga o banco do `DATABASE_URL` sem passar pela trava. Migration que falhou em
produção: `docs/MIGRATIONS.md`.

## 🌱 Seeds

Para popular o banco de dados com dados iniciais:

```bash
npx prisma db seed
```

## 📦 Build para Produção

```bash
npm run build
npm run start:prod
```

## 🐳 Docker

O projeto inclui um `docker-compose.yml` para facilitar o desenvolvimento local. Os serviços incluídos são:

- **PostgreSQL**: Banco de dados principal
- **Redis**: reservado (o código ainda não usa)
- **MailHog**: Servidor SMTP para testes de email

## 📦 Módulos já implementados além da Fase 1

Eventos/Calendário, Escalas de Serviço, Pedidos de Oração, Intenções de Missa, Pastorais/Ministérios,
Catequese, Sacramentos, Finanças e Dízimo, Planos e faturamento da plataforma, Reivindicação de
paróquia e Notificações Push já existem no código (`src/modules/`).

## 📄 Licença

Este projeto está sob a licença MIT.

---

**Desenvolvido com ❤️ para a comunidade católica**

