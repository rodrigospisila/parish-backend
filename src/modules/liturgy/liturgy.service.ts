import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { addDaysYmd, parseYmd, todayYmd } from '../../common/schedule-time';
import { timeZoneForState } from '../masses/map-search.utils';

export interface LiturgyReading {
  title: string;
  text: string;
  reference: string;
}

export interface LiturgyData {
  date: string;
  liturgy: string;
  liturgicalColor: string;
  firstReading?: LiturgyReading;
  psalm?: LiturgyReading;
  secondReading?: LiturgyReading;
  gospel?: LiturgyReading;
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * Falha também fica guardada (cache negativo, por data): com a API fora,
 * cada abertura do app esperava os 10 s do timeout de novo (R3#50).
 */
const FAILURE_TTL_MS = 5 * 60 * 1000;
/**
 * A rota é pública: só datas perto de hoje vão à API de terceiros (um robô
 * percorrendo séculos martelava a API e enchia a memória). O cache tem teto
 * (LRU) e guarda a entrada vencida para servir quando a API cair.
 */
const MAX_DAYS_FROM_TODAY = 400;
const MAX_CACHE_ENTRIES = 800;

/**
 * Liturgia diária (API pública liturgia.up.railway.app).
 * A API NÃO tem a rota /AAAA-MM-DD (404): a data vai em ?dia=&mes=&ano= (B34).
 * Sem resposta válida para a data pedida, devolve 503 — nunca inventa
 * "Tempo Comum / Verde" como se fosse dado real, e nunca guarda a liturgia
 * de um dia sob a chave de outro.
 */
@Injectable()
export class LiturgyService {
  private readonly logger = new Logger(LiturgyService.name);
  private readonly apiUrl: string;
  private readonly cache = new Map<string, { data: LiturgyData; expiresAt: number }>();
  private readonly failures = new Map<string, { message: string; expiresAt: number }>();
  /** Uma busca por data de cada vez: na virada do dia, os acessos simultâneos esperam a mesma. */
  private readonly inFlight = new Map<string, Promise<LiturgyData>>();

  constructor(private readonly configService: ConfigService) {
    this.apiUrl = (
      this.configService.get('CNBB_LITURGY_API_URL') || 'https://liturgia.up.railway.app'
    ).replace(/\/+$/, '');
  }

  /** 'AAAA-MM-DD' válido (rejeita 2026-02-30) ou 400. */
  static assertValidDate(date: string): string {
    const value = String(date ?? '').trim();
    if (!parseYmd(value)) {
      throw new BadRequestException('Formato de data inválido. Use AAAA-MM-DD');
    }
    return value;
  }

  async getLiturgyByDate(date: string): Promise<LiturgyData> {
    const day = LiturgyService.assertValidDate(date);
    const today = todayYmd();
    if (day < addDaysYmd(today, -MAX_DAYS_FROM_TODAY) || day > addDaysYmd(today, MAX_DAYS_FROM_TODAY)) {
      throw new BadRequestException('Liturgia disponível só para datas até um ano antes ou depois de hoje');
    }

    const cached = this.cache.get(day);
    if (cached && cached.expiresAt > Date.now()) {
      this.touch(day, cached);
      return cached.data;
    }

    const failed = this.failures.get(day);
    if (failed && failed.expiresAt > Date.now()) {
      if (cached) return cached.data;
      throw new ServiceUnavailableException(failed.message);
    }

    const running = this.inFlight.get(day);
    if (running) return running;

    const request = this.fetchLiturgy(day)
      .catch((error) => {
        // API fora: a última liturgia boa daquela data vale mais que um 503
        if (cached) {
          this.logger.warn(`Liturgia do dia ${day} servida do cache vencido (API indisponível)`);
          return cached.data;
        }
        throw error;
      })
      .finally(() => this.inFlight.delete(day));
    this.inFlight.set(day, request);
    return request;
  }

  /** Marca a data como usada agora (fim da fila do LRU). */
  private touch(day: string, entry: { data: LiturgyData; expiresAt: number }) {
    this.cache.delete(day);
    this.cache.set(day, entry);
  }

  private async fetchLiturgy(day: string): Promise<LiturgyData> {
    const [year, month, dayOfMonth] = day.split('-');
    try {
      const response = await axios.get(`${this.apiUrl}/`, {
        params: { dia: dayOfMonth, mes: month, ano: year },
        timeout: REQUEST_TIMEOUT_MS,
      });
      const apiDate = this.normalizeApiDate(response.data?.data || response.data?.date);
      // A API devolve a data que respondeu: outra data = não é a liturgia pedida
      if (!response.data || typeof response.data !== 'object' || (apiDate && apiDate !== day)) {
        this.logger.warn(`API de liturgia respondeu ${apiDate ?? 'sem data'} para ${day}`);
        throw new ServiceUnavailableException('Liturgia indisponível para esta data no momento');
      }
      const liturgyData = this.parseLiturgyResponse(response.data, day);
      if (!liturgyData) {
        this.logger.warn(`API de liturgia respondeu sem tempo litúrgico/cor para ${day}`);
        throw new ServiceUnavailableException('Liturgia indisponível para esta data no momento');
      }
      this.touch(day, { data: liturgyData, expiresAt: Date.now() + CACHE_TTL_MS });
      if (this.cache.size > MAX_CACHE_ENTRIES) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.failures.delete(day);
      this.logger.log(`Liturgia do dia ${day} obtida da API`);
      return liturgyData;
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        this.rememberFailure(day, error.message);
        throw error;
      }
      const message = axios.isAxiosError(error) ? `${error.response?.status ?? ''} ${error.message}`.trim() : String(error);
      this.logger.error(`Erro ao buscar liturgia do dia ${day}: ${message}`);
      const publicMessage = 'Liturgia indisponível no momento. Tente novamente mais tarde.';
      this.rememberFailure(day, publicMessage);
      throw new ServiceUnavailableException(publicMessage);
    }
  }

  /** Guarda a falha da data por alguns minutos (limpa as vencidas antes de crescer). */
  private rememberFailure(day: string, message: string) {
    if (this.failures.size >= 1000) {
      const now = Date.now();
      for (const [key, value] of this.failures) if (value.expiresAt <= now) this.failures.delete(key);
      if (this.failures.size >= 1000) this.failures.clear();
    }
    this.failures.set(day, { message, expiresAt: Date.now() + FAILURE_TTL_MS });
  }

  /**
   * Liturgia de hoje no calendário de quem pede, não no fuso do processo: pela
   * UF (`?uf=MT` → Cuiabá), senão Brasília. Sem a UF, entre 22h e meia-noite
   * no oeste do país já vinham as leituras de amanhã.
   */
  async getTodayLiturgy(uf?: string): Promise<LiturgyData> {
    return this.getLiturgyByDate(todayYmd(new Date(), timeZoneForState(uf)));
  }

  private normalizeApiDate(value?: string): string | null {
    if (!value) {
      return null;
    }

    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return value;
    }

    if (/^\d{2}\/\d{2}\/\d{4}$/.test(value)) {
      const [day, month, year] = value.split('/');
      return `${year}-${month}-${day}`;
    }

    return null;
  }

  /** Converte a resposta da API; null quando faltam tempo litúrgico ou cor (não inventa). */
  private parseLiturgyResponse(data: any, date: string): LiturgyData | null {
    const liturgy = data.liturgia || data.liturgy;
    const liturgicalColor = data.cor || data.color;
    if (!liturgy || !liturgicalColor) {
      return null;
    }
    return {
      date,
      liturgy,
      liturgicalColor,
      firstReading: data.primeiraLeitura || data.firstReading
        ? {
            title: data.primeiraLeitura?.titulo || data.firstReading?.title || 'Primeira Leitura',
            text: data.primeiraLeitura?.texto || data.firstReading?.text || '',
            reference: data.primeiraLeitura?.referencia || data.firstReading?.reference || '',
          }
        : undefined,
      psalm: data.salmo || data.psalm
        ? {
            title: data.salmo?.titulo || data.psalm?.title || 'Salmo',
            text: data.salmo?.texto || data.psalm?.text || '',
            reference: data.salmo?.referencia || data.psalm?.reference || '',
          }
        : undefined,
      secondReading: data.segundaLeitura || data.secondReading
        ? {
            title: data.segundaLeitura?.titulo || data.secondReading?.title || 'Segunda Leitura',
            text: data.segundaLeitura?.texto || data.secondReading?.text || '',
            reference: data.segundaLeitura?.referencia || data.secondReading?.reference || '',
          }
        : undefined,
      gospel: data.evangelho || data.gospel
        ? {
            title: data.evangelho?.titulo || data.gospel?.title || 'Evangelho',
            text: data.evangelho?.texto || data.gospel?.text || '',
            reference: data.evangelho?.referencia || data.gospel?.reference || '',
          }
        : undefined,
    };
  }
}
