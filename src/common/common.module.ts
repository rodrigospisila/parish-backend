import { Module, Global } from '@nestjs/common';
import { HierarchyService } from './hierarchy.service';
import { AuditService } from './audit.service';
import { AuditController } from './audit.controller';
import { ScheduleConflictsService } from './schedule-conflicts.service';
import { EnforcementHitsService } from './enforcement-hits.service';

// PrismaService vem do PrismaModule (global). Declará-lo de novo aqui criava um
// segundo PrismaClient, com pool de conexões próprio, para estes serviços.
@Global()
@Module({
  controllers: [AuditController],
  providers: [HierarchyService, AuditService, ScheduleConflictsService, EnforcementHitsService],
  exports: [HierarchyService, AuditService, ScheduleConflictsService, EnforcementHitsService],
})
export class CommonModule {}
