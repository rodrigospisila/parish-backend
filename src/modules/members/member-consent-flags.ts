import { ConsentType } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';

/** Selos só-leitura de consentimento que a equipe vê na lista e na ficha (LGPD-09). */
export interface MemberConsentFlags {
  /**
   * Revogou o tratamento de dados: existe Consent DATA_PROCESSING com
   * `granted: false`. Cadastro antigo sem registro NÃO conta como revogado.
   */
  consentRevoked: boolean;
  /**
   * Não autoriza uso de imagem: Consent IMAGE_USE com `granted: false`, ou sem
   * registro (uso de imagem só com autorização expressa).
   */
  imageUseDenied: boolean;
}

/** Selos de cada membro numa consulta só (sem N+1). Sem registro = não revogou e sem autorização de imagem. */
export async function loadMemberConsentFlags(
  prisma: Pick<PrismaService, 'consent'>,
  memberIds: string[],
): Promise<Map<string, MemberConsentFlags>> {
  const ids = [...new Set(memberIds)];
  const flags = new Map<string, MemberConsentFlags>(
    ids.map((id) => [id, { consentRevoked: false, imageUseDenied: true }]),
  );
  if (!ids.length) return flags;

  const consents = await prisma.consent.findMany({
    where: { memberId: { in: ids }, type: { in: [ConsentType.DATA_PROCESSING, ConsentType.IMAGE_USE] } },
    select: { memberId: true, type: true, granted: true },
  });
  for (const consent of consents) {
    const flag = flags.get(consent.memberId);
    if (!flag) continue;
    if (consent.type === ConsentType.DATA_PROCESSING) flag.consentRevoked = !consent.granted;
    else flag.imageUseDenied = !consent.granted;
  }
  return flags;
}

/** Acrescenta `consentRevoked` e `imageUseDenied` a cada linha (campos novos, nada sai). */
export async function withMemberConsentFlags<T extends { id: string }>(
  prisma: Pick<PrismaService, 'consent'>,
  rows: T[],
): Promise<Array<T & MemberConsentFlags>> {
  const flags = await loadMemberConsentFlags(prisma, rows.map((row) => row.id));
  return rows.map((row) => ({ ...row, ...flags.get(row.id)! }));
}
