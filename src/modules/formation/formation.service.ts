import { Injectable, NotFoundException, ForbiddenException, BadRequestException, ConflictException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService, CurrentUser } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';
import { PdfService } from '../pdf/pdf.service';
import { memberOfParishWhere } from '../pastorals/coordination-scope';
import { formatCivilDate, parseCivilDate } from '../catechesis/civil-date';

/**
 * Formação de agentes (roadmap 3.4).
 * Trilhas → cursos → inscrições → conclusão (com validade/renovação) → certificado.
 * Pré-requisito: cursos podem ser exigidos para uma função (checkPrerequisite),
 * base para bloquear escalação sem formação válida.
 */
@Injectable()
export class FormationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchyService: HierarchyService,
    private readonly auditService: AuditService,
    private readonly pdfService: PdfService,
  ) {}

  private auditActor(user: CurrentUser) {
    return { id: user.id, email: user.email, role: user.role };
  }

  private isParishManager(role: UserRole) {
    return (
      role === UserRole.SYSTEM_ADMIN ||
      role === UserRole.DIOCESAN_ADMIN ||
      role === UserRole.PARISH_ADMIN
    );
  }

  /**
   * Escopo das LISTAGENS de formação (catálogo é da paróquia): filtro para
   * campos `parishId`/`parish`. `{}` = sem restrição (SYSTEM_ADMIN); `null` =
   * sem escopo resolvido → lista vazia (negar por padrão). Diocesano vê só a
   * própria diocese; sem parishId no usuário, vale a paróquia da comunidade.
   */
  private async parishScopeWhere(user: CurrentUser): Promise<Record<string, unknown> | null> {
    if (user.role === UserRole.SYSTEM_ADMIN) return {};
    if (user.role === UserRole.DIOCESAN_ADMIN) {
      return user.dioceseId ? { parish: { dioceseId: user.dioceseId } } : null;
    }
    if (user.parishId) return { parishId: user.parishId };
    if (user.role !== UserRole.PARISH_ADMIN && user.communityId) {
      const community = await this.prisma.community.findUnique({
        where: { id: user.communityId },
        select: { parishId: true },
      });
      if (community?.parishId) return { parishId: community.parishId };
    }
    return null;
  }

  private requireParish(user: CurrentUser) {
    if (user.role === UserRole.SYSTEM_ADMIN) return user.parishId ?? null;
    if (!user.parishId) throw new BadRequestException('Usuário sem paróquia vinculada');
    return user.parishId;
  }

  // ===== TRILHAS E CURSOS (catálogo por paróquia) =====

  async createTrack(dto: { name: string; description?: string }, user: CurrentUser) {
    if (!this.isParishManager(user.role)) throw new ForbiddenException('Sem permissão');
    const name = typeof dto?.name === 'string' ? dto.name.trim().slice(0, 120) : '';
    if (!name) throw new BadRequestException('Informe o nome da trilha');
    const parishId = this.requireParish(user);
    if (!parishId) throw new BadRequestException('parishId é obrigatório');
    return this.prisma.formationTrack.create({
      data: { name, description: typeof dto.description === 'string' ? dto.description : null, parishId },
    });
  }

  async listTracks(user: CurrentUser) {
    const scope = await this.parishScopeWhere(user);
    if (!scope) return [];
    const where: any = { deletedAt: null, ...scope };
    return this.prisma.formationTrack.findMany({
      where,
      include: { _count: { select: { courses: true } } },
      orderBy: { name: 'asc' },
    });
  }

  private async loadTrackInScope(trackId: string, user: CurrentUser) {
    const track = await this.prisma.formationTrack.findFirst({ where: { id: trackId, deletedAt: null } });
    if (!track) throw new NotFoundException('Trilha não encontrada');
    if (user.role !== UserRole.SYSTEM_ADMIN && track.parishId !== user.parishId) {
      throw new ForbiddenException('Trilha fora do seu escopo');
    }
    return track;
  }

  async updateTrack(id: string, dto: { name?: string; description?: string | null }, user: CurrentUser) {
    if (!this.isParishManager(user.role)) throw new ForbiddenException('Sem permissão');
    await this.loadTrackInScope(id, user);
    const data: { name?: string; description?: string | null } = {};
    if (dto.name !== undefined) {
      const name = dto.name.trim().slice(0, 120);
      if (!name) throw new BadRequestException('Informe o nome da trilha');
      data.name = name;
    }
    if (dto.description !== undefined) data.description = dto.description?.trim() || null;
    const track = await this.prisma.formationTrack.update({ where: { id }, data });
    await this.auditService.log({ actor: this.auditActor(user), action: 'UPDATE', entity: 'FormationTrack', entityId: id, metadata: { fields: Object.keys(data) } });
    return track;
  }

  /** Exclusão lógica da trilha; os cursos dela continuam, só deixam de ter trilha. */
  async removeTrack(id: string, user: CurrentUser) {
    if (!this.isParishManager(user.role)) throw new ForbiddenException('Sem permissão');
    await this.loadTrackInScope(id, user);
    await this.prisma.$transaction([
      this.prisma.formationCourse.updateMany({ where: { trackId: id }, data: { trackId: null } }),
      this.prisma.formationTrack.update({ where: { id }, data: { deletedAt: new Date() } }),
    ]);
    await this.auditService.log({ actor: this.auditActor(user), action: 'SOFT_DELETE', entity: 'FormationTrack', entityId: id });
    return { id, removed: true };
  }

  async createCourse(
    dto: { name: string; description?: string; trackId?: string; validityMonths?: number; requiredForRole?: string },
    user: CurrentUser,
  ) {
    if (!this.isParishManager(user.role) && user.role !== UserRole.COMMUNITY_COORDINATOR) {
      throw new ForbiddenException('Sem permissão');
    }
    // Campos validados (nome ausente ou validade "abc" → 500 no Prisma)
    const name = typeof dto?.name === 'string' ? dto.name.trim().slice(0, 160) : '';
    if (!name) throw new BadRequestException('Informe o nome do curso');
    const validityMonths =
      dto.validityMonths === undefined || dto.validityMonths === null ? null : Number(dto.validityMonths);
    if (validityMonths !== null && (!Number.isInteger(validityMonths) || validityMonths < 1 || validityMonths > 240)) {
      throw new BadRequestException('Validade inválida — informe os meses (1 a 240)');
    }
    if (dto.requiredForRole !== undefined && dto.requiredForRole !== null && typeof dto.requiredForRole !== 'string') {
      throw new BadRequestException('Função exigida inválida — informe um texto');
    }
    const parishId = this.requireParish(user);
    if (!parishId) throw new BadRequestException('parishId é obrigatório');
    // Trilha do body: só da MESMA paróquia (o curso apareceria na trilha alheia)
    if (dto.trackId) {
      const track = await this.prisma.formationTrack.findFirst({
        where: { id: dto.trackId, parishId, deletedAt: null },
        select: { id: true },
      });
      if (!track) throw new BadRequestException('Trilha não encontrada nesta paróquia');
    }

    const course = await this.prisma.formationCourse.create({
      data: {
        name,
        description: typeof dto.description === 'string' ? dto.description : null,
        parishId,
        trackId: dto.trackId ?? null,
        validityMonths,
        requiredForRole: dto.requiredForRole?.trim() || null,
      },
    });
    await this.auditService.log({ actor: this.auditActor(user), action: 'CREATE', entity: 'FormationCourse', entityId: course.id });
    return course;
  }

  /**
   * Corrige o curso. Validade nova vale para as próximas conclusões; as já
   * lançadas mantêm o vencimento calculado na época.
   */
  async updateCourse(
    id: string,
    dto: {
      name?: string;
      description?: string | null;
      trackId?: string | null;
      validityMonths?: number | null;
      requiredForRole?: string | null;
    },
    user: CurrentUser,
  ) {
    if (!this.isParishManager(user.role) && user.role !== UserRole.COMMUNITY_COORDINATOR) {
      throw new ForbiddenException('Sem permissão');
    }
    const course = await this.loadCourseInScope(id, user);
    const data: {
      name?: string;
      description?: string | null;
      trackId?: string | null;
      validityMonths?: number | null;
      requiredForRole?: string | null;
    } = {};
    if (dto.name !== undefined) {
      const name = dto.name.trim().slice(0, 160);
      if (!name) throw new BadRequestException('Informe o nome do curso');
      data.name = name;
    }
    if (dto.description !== undefined) data.description = dto.description?.trim() || null;
    if (dto.trackId !== undefined) {
      if (dto.trackId) {
        const track = await this.prisma.formationTrack.findFirst({
          where: { id: dto.trackId, parishId: course.parishId, deletedAt: null },
          select: { id: true },
        });
        if (!track) throw new BadRequestException('Trilha não encontrada nesta paróquia');
      }
      data.trackId = dto.trackId || null;
    }
    if (dto.validityMonths !== undefined) {
      const months = dto.validityMonths === null ? null : Number(dto.validityMonths);
      if (months !== null && (!Number.isInteger(months) || months < 1 || months > 240)) {
        throw new BadRequestException('Validade inválida — informe os meses (1 a 240)');
      }
      data.validityMonths = months;
    }
    if (dto.requiredForRole !== undefined) data.requiredForRole = dto.requiredForRole?.trim() || null;

    const updated = await this.prisma.formationCourse.update({ where: { id }, data });
    await this.auditService.log({ actor: this.auditActor(user), action: 'UPDATE', entity: 'FormationCourse', entityId: id, metadata: { fields: Object.keys(data) } });
    return updated;
  }

  /** Exclusão lógica do curso — só sem inscritos (o histórico de formação dos agentes fica). */
  async removeCourse(id: string, user: CurrentUser) {
    if (!this.isParishManager(user.role) && user.role !== UserRole.COMMUNITY_COORDINATOR) {
      throw new ForbiddenException('Sem permissão');
    }
    await this.loadCourseInScope(id, user);
    const enrolled = await this.prisma.formationEnrollment.count({ where: { courseId: id } });
    if (enrolled > 0) {
      throw new ConflictException(
        `Este curso tem ${enrolled} ${enrolled === 1 ? 'inscrição' : 'inscrições'}. Retire as inscrições antes de excluir.`,
      );
    }
    await this.prisma.formationCourse.update({ where: { id }, data: { deletedAt: new Date() } });
    await this.auditService.log({ actor: this.auditActor(user), action: 'SOFT_DELETE', entity: 'FormationCourse', entityId: id });
    return { id, removed: true };
  }

  async listCourses(user: CurrentUser) {
    const scope = await this.parishScopeWhere(user);
    if (!scope) return [];
    const where: any = { deletedAt: null, ...scope };
    return this.prisma.formationCourse.findMany({
      where,
      include: { track: { select: { name: true } }, _count: { select: { enrollments: true } } },
      orderBy: { name: 'asc' },
    });
  }

  /** Inscrições de um curso (para acompanhamento, conclusão e certificados). */
  async listEnrollments(courseId: string, user: CurrentUser) {
    await this.loadCourseInScope(courseId, user);
    return this.prisma.formationEnrollment.findMany({
      where: { courseId },
      include: { member: { select: { id: true, fullName: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  private async loadCourseInScope(courseId: string, user: CurrentUser) {
    const course = await this.prisma.formationCourse.findFirst({ where: { id: courseId, deletedAt: null } });
    if (!course) throw new NotFoundException('Curso não encontrado');
    if (user.role !== UserRole.SYSTEM_ADMIN && course.parishId !== user.parishId) {
      throw new ForbiddenException('Curso fora do seu escopo');
    }
    return course;
  }

  // ===== INSCRIÇÃO E CONCLUSÃO =====

  async enroll(courseId: string, memberId: string, user: CurrentUser) {
    const course = await this.loadCourseInScope(courseId, user);
    // O inscrito precisa ser da paróquia do curso (comunidade principal ou
    // vínculo ativo): memberId de outra paróquia não entra na lista do curso
    if (!memberId) throw new BadRequestException('Informe o membro');
    const member = await this.prisma.member.findFirst({
      where: memberOfParishWhere(memberId, course.parishId),
      select: { id: true },
    });
    if (!member) throw new NotFoundException('Membro não encontrado nesta paróquia');

    const enrollment = await this.prisma.formationEnrollment.upsert({
      where: { courseId_memberId: { courseId, memberId } },
      create: { courseId, memberId },
      update: { status: 'ENROLLED', completedAt: null, expiresAt: null },
    });
    await this.auditService.log({ actor: this.auditActor(user), action: 'CREATE', entity: 'FormationEnrollment', entityId: enrollment.id });
    return enrollment;
  }

  async complete(enrollmentId: string, dto: { date?: string }, user: CurrentUser) {
    const enrollment = await this.prisma.formationEnrollment.findUnique({
      where: { id: enrollmentId },
      include: { course: true },
    });
    if (!enrollment) throw new NotFoundException('Inscrição não encontrada');
    if (user.role !== UserRole.SYSTEM_ADMIN && enrollment.course.parishId !== user.parishId) {
      throw new ForbiddenException('Fora do seu escopo');
    }

    // Data civil validada (400, não 500) e ancorada ao meio-dia de Brasília:
    // meia-noite UTC saía no certificado como o dia anterior
    const completedAt = dto.date ? parseCivilDate(dto.date, 'Data da conclusão') : new Date();
    let expiresAt: Date | null = null;
    if (enrollment.course.validityMonths) {
      expiresAt = new Date(completedAt);
      expiresAt.setMonth(expiresAt.getMonth() + enrollment.course.validityMonths);
    }

    const updated = await this.prisma.formationEnrollment.update({
      where: { id: enrollmentId },
      data: { status: 'COMPLETED', completedAt, expiresAt },
    });
    await this.auditService.log({ actor: this.auditActor(user), action: 'UPDATE', entity: 'FormationEnrollment', entityId: enrollmentId, metadata: { completed: true, expiresAt } });
    return updated;
  }

  private async loadEnrollmentInScope(enrollmentId: string, user: CurrentUser) {
    const enrollment = await this.prisma.formationEnrollment.findUnique({
      where: { id: enrollmentId },
      include: { course: { select: { parishId: true } } },
    });
    if (!enrollment) throw new NotFoundException('Inscrição não encontrada');
    if (user.role !== UserRole.SYSTEM_ADMIN && enrollment.course.parishId !== user.parishId) {
      throw new ForbiddenException('Fora do seu escopo');
    }
    return enrollment;
  }

  /** Retira a inscrição feita por engano. Concluída: desfazer a conclusão antes. */
  async removeEnrollment(enrollmentId: string, user: CurrentUser) {
    const enrollment = await this.loadEnrollmentInScope(enrollmentId, user);
    if (enrollment.status === 'COMPLETED') {
      throw new BadRequestException('Esta formação já foi concluída. Desfaça a conclusão antes de retirar a inscrição.');
    }
    // Só apaga se continua não concluída (conclusão simultânea não se perde)
    const { count } = await this.prisma.formationEnrollment.deleteMany({
      where: { id: enrollmentId, status: { not: 'COMPLETED' } },
    });
    if (!count) throw new ConflictException('A inscrição mudou enquanto você editava. Atualize a página.');
    await this.auditService.log({ actor: this.auditActor(user), action: 'DELETE', entity: 'FormationEnrollment', entityId: enrollmentId });
    return { id: enrollmentId, removed: true };
  }

  /** Desfaz a conclusão lançada por engano — só enquanto o certificado não foi emitido. */
  async reopenEnrollment(enrollmentId: string, user: CurrentUser) {
    const enrollment = await this.loadEnrollmentInScope(enrollmentId, user);
    if (enrollment.status !== 'COMPLETED') {
      throw new BadRequestException('Esta formação ainda não foi concluída');
    }
    if (enrollment.certificateIssuedAt) {
      throw new ConflictException('O certificado desta formação já foi emitido; a conclusão não pode ser desfeita.');
    }
    const { count } = await this.prisma.formationEnrollment.updateMany({
      where: { id: enrollmentId, status: 'COMPLETED', certificateIssuedAt: null },
      data: { status: 'ENROLLED', completedAt: null, expiresAt: null },
    });
    if (!count) throw new ConflictException('A inscrição mudou enquanto você editava. Atualize a página.');
    await this.auditService.log({ actor: this.auditActor(user), action: 'UPDATE', entity: 'FormationEnrollment', entityId: enrollmentId, metadata: { reopened: true } });
    return this.prisma.formationEnrollment.findUnique({ where: { id: enrollmentId } });
  }

  /** Inscrições com formação vencida ou pendente (identificação de agentes). */
  async getPendingOrExpired(user: CurrentUser) {
    const scope = await this.parishScopeWhere(user);
    if (!scope) return [];
    const where: any = Object.keys(scope).length ? { course: scope } : {};
    const now = new Date();
    const enrollments = await this.prisma.formationEnrollment.findMany({
      where: {
        ...where,
        OR: [{ status: 'ENROLLED' }, { status: 'COMPLETED', expiresAt: { lt: now } }],
      },
      include: {
        member: { select: { id: true, fullName: true } },
        course: { select: { name: true } },
      },
    });
    return enrollments.map((e) => ({
      enrollmentId: e.id,
      member: e.member,
      course: e.course.name,
      situation: e.status === 'ENROLLED' ? 'pendente' : 'vencida',
      expiresAt: e.expiresAt,
    }));
  }

  /**
   * Verifica se o membro tem formação VÁLIDA para exercer uma função.
   * Se nenhum curso é exigido para a função, considera-se apto.
   * Base para o bloqueio de escalação (integração opcional com escala).
   */
  async checkPrerequisite(
    memberId: string,
    role: string,
    user: CurrentUser,
  ): Promise<{ eligible: boolean; missing: string[] }> {
    if (!memberId || !role) throw new BadRequestException('Informe memberId e role');
    // O membro precisa estar no escopo de quem consulta; os cursos exigidos são
    // os da paróquia dele (o catálogo é por paróquia — nunca o país inteiro)
    const scope = await this.parishScopeWhere(user);
    if (!scope) throw new NotFoundException('Membro não encontrado');
    let parishId: string | null = null;
    if (typeof scope.parishId === 'string') {
      const member = await this.prisma.member.findFirst({
        where: memberOfParishWhere(memberId, scope.parishId),
        select: { id: true },
      });
      if (member) parishId = scope.parishId;
    } else {
      const member = await this.prisma.member.findFirst({
        where: { id: memberId, deletedAt: null, community: scope },
        select: { community: { select: { parishId: true } } },
      });
      parishId = member?.community?.parishId ?? null;
    }
    if (!parishId) throw new NotFoundException('Membro não encontrado');

    const requiredCourses = await this.prisma.formationCourse.findMany({
      where: { requiredForRole: role, deletedAt: null, parishId },
      select: { id: true, name: true, validityMonths: true },
    });
    if (requiredCourses.length === 0) {
      return { eligible: true, missing: [] };
    }

    const now = new Date();
    const missing: string[] = [];
    for (const course of requiredCourses) {
      const enrollment = await this.prisma.formationEnrollment.findUnique({
        where: { courseId_memberId: { courseId: course.id, memberId } },
      });
      const valid =
        enrollment?.status === 'COMPLETED' &&
        (!enrollment.expiresAt || enrollment.expiresAt >= now);
      if (!valid) missing.push(course.name);
    }
    return { eligible: missing.length === 0, missing };
  }

  // ===== CERTIFICADO (PDF) =====

  async generateCertificate(enrollmentId: string, user: CurrentUser): Promise<Buffer> {
    const enrollment = await this.prisma.formationEnrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        course: { include: { parish: { select: { name: true } } } },
        member: { select: { id: true, fullName: true } },
      },
    });
    if (!enrollment) throw new NotFoundException('Inscrição não encontrada');
    if (user.role !== UserRole.SYSTEM_ADMIN && enrollment.course.parishId !== user.parishId) {
      throw new ForbiddenException('Fora do seu escopo');
    }
    if (enrollment.status !== 'COMPLETED' || !enrollment.completedAt) {
      throw new BadRequestException('Certificado disponível apenas para formações concluídas');
    }

    await this.prisma.formationEnrollment.update({
      where: { id: enrollmentId },
      data: { certificateIssuedAt: new Date() },
    });
    await this.auditService.log({ actor: this.auditActor(user), action: 'EXPORT', entity: 'FormationEnrollment', entityId: enrollmentId, metadata: { certificate: true } });

    return this.pdfService.renderTableDocument({
      title: 'Certificado de Formação',
      subtitle: enrollment.course.parish.name,
      sections: [
        {
          columns: ['Campo', 'Valor'],
          widths: [1, 2],
          rows: [
            ['Participante', enrollment.member.fullName],
            ['Curso', enrollment.course.name],
            ['Conclusão', formatCivilDate(enrollment.completedAt)],
            ['Validade', enrollment.expiresAt ? formatCivilDate(enrollment.expiresAt) : 'Sem expiração'],
          ],
        },
      ],
      footer: `Emitido em ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`,
    });
  }
}
