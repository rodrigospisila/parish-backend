import { CommunitiesMapService } from './communities-map.service';
import { ACCENTED, PLAIN } from './list-paging';

describe('CommunitiesMapService.list — busca do mapa do território (WTER-12)', () => {
  it('busca sem acento e sem caixa em nome, cidade e paróquia, com curingas escapados', async () => {
    const prisma: any = { $queryRawUnsafe: jest.fn().mockResolvedValue([]) };
    const service = new CommunitiesMapService(prisma);

    await service.list({ q: '  São  JOSÉ_1 ' });
    const [sql, ...params] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(params.slice(0, 3)).toEqual(['%sao jose\\_1%', ACCENTED, PLAIN]);
    for (const col of ['c.name', 'c.city', 'p.name']) {
      expect(sql).toContain(`translate(lower(${col}), $2, $3) LIKE $1`);
    }
    expect(sql).not.toContain('ILIKE');
  });

  it('sem termo: nenhum filtro de busca', async () => {
    const prisma: any = { $queryRawUnsafe: jest.fn().mockResolvedValue([]) };
    await new CommunitiesMapService(prisma).list({ q: '   ' });
    const [sql, ...params] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(sql).not.toContain('translate(');
    expect(params).toEqual([3001]);
  });
});
