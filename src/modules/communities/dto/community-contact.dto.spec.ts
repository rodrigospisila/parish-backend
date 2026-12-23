import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateCommunityDto } from './create-community.dto';
import { UpdateCommunityDto } from './update-community.dto';

/**
 * F10: comunidades com telefone/e-mail gravados como '' (painel apagando o
 * contato) apareciam como contato "vazio" no app e contavam como preenchidas.
 */
describe('Comunidade: telefone e e-mail vazios viram null', () => {
  const base = { name: 'Capela São José', address: 'Rua A, 1', city: 'Imbituva', state: 'PR', zipCode: '84430-000', parishId: 'p1' };

  it.each(['', '   ', '\t'])('create: %j → null (e continua válido)', async (vazio) => {
    const dto = plainToInstance(CreateCommunityDto, { ...base, phone: vazio, email: vazio });
    expect(dto.phone).toBeNull();
    expect(dto.email).toBeNull();
    expect(await validate(dto)).toHaveLength(0);
  });

  it('update: vazio limpa o contato (null), ausente fica ausente', async () => {
    const dto = plainToInstance(UpdateCommunityDto, { phone: ' ', email: '' });
    expect(dto.phone).toBeNull();
    expect(dto.email).toBeNull();
    expect(await validate(dto)).toHaveLength(0);
    const semContato = plainToInstance(UpdateCommunityDto, { name: 'Matriz' });
    expect(semContato).not.toHaveProperty('phone');
    expect(semContato).not.toHaveProperty('email');
  });

  it('WINI-22: UF com 2 letras (minúscula vira maiúscula), tamanhos limitados, mensagens em português', async () => {
    const ok = plainToInstance(CreateCommunityDto, { ...base, state: ' pr ', city: ' Imbituva ' });
    expect(ok.state).toBe('PR');
    expect(ok.city).toBe('Imbituva');
    expect(await validate(ok)).toHaveLength(0);

    const ruim = plainToInstance(CreateCommunityDto, { ...base, state: 'P1', zipCode: '8443000000000', city: '  ' });
    const erros = await validate(ruim);
    expect(erros.map((e) => e.property).sort()).toEqual(['city', 'state', 'zipCode']);
    expect(erros.find((e) => e.property === 'state')?.constraints).toEqual({
      matches: 'UF inválida: use a sigla com 2 letras',
    });

    // Edição parcial sem UF continua válida
    expect(await validate(plainToInstance(UpdateCommunityDto, { name: 'Matriz' }))).toHaveLength(0);
  });

  it('preenchido: só tira os espaços das pontas', () => {
    const dto = plainToInstance(CreateCommunityDto, { ...base, phone: ' (42) 3436-1234 ', email: ' matriz@paroquia.org ' });
    expect(dto.phone).toBe('(42) 3436-1234');
    expect(dto.email).toBe('matriz@paroquia.org');
  });
});
