import { Module } from '@nestjs/common';
import { ConsentsService } from './consents.service';
import { ConsentsController, LegalController } from './consents.controller';

@Module({
  controllers: [ConsentsController, LegalController],
  providers: [ConsentsService],
  exports: [ConsentsService],
})
export class ConsentsModule {}
