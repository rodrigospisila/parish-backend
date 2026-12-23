import { Controller, Get, Param, Query } from '@nestjs/common';
import { LiturgyService, LiturgyData } from './liturgy.service';

@Controller('liturgy')
export class LiturgyController {
  constructor(private readonly liturgyService: LiturgyService) {}

  // `uf` (opcional): o "hoje" segue o fuso do estado (AC, AM, MT...); sem ela, Brasília
  @Get('today')
  getTodayLiturgy(@Query('uf') uf?: string): Promise<LiturgyData> {
    return this.liturgyService.getTodayLiturgy(uf);
  }

  @Get(':date')
  getLiturgyByDate(@Param('date') date: string): Promise<LiturgyData> {
    // Formato AAAA-MM-DD e data real; inválida é 400 (antes: Error cru → 500)
    return this.liturgyService.getLiturgyByDate(LiturgyService.assertValidDate(date));
  }
}
