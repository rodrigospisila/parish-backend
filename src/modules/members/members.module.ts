import { Module } from '@nestjs/common';
import { MembersService } from './members.service';
import { MembersController } from './members.controller';
import { MemberImportService } from './member-import.service';
import { PaymentsModule } from '../payments/payments.module';
import { ProductEventsModule } from '../product-events/product-events.module';
import { TitheScheduleCancellationService } from '../tithe/tithe-schedule-cancellation.service';

@Module({
  // Só a fábrica de provedores (sem o TitheModule): anonimizar cancela o dízimo automático;
  // ProductEventsModule: a importação concluída conta como evento de uso
  imports: [PaymentsModule, ProductEventsModule],
  providers: [MembersService, MemberImportService, TitheScheduleCancellationService],
  controllers: [MembersController],
  exports: [MembersService],
})
export class MembersModule {}
