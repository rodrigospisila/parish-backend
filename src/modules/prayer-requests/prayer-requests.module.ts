import { Module } from '@nestjs/common';
import { PrayerRequestsService } from './prayer-requests.service';
import { PrayerRequestsController } from './prayer-requests.controller';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  // Aviso à moderação quando um pedido do mural é denunciado
  imports: [NotificationsModule],
  providers: [PrayerRequestsService],
  controllers: [PrayerRequestsController]
})
export class PrayerRequestsModule {}
