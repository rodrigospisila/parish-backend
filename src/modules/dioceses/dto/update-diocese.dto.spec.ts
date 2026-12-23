import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateDioceseDto } from './create-diocese.dto';
import { UpdateDioceseDto } from './update-diocese.dto';
import { CreateParishDto } from '../../parishes/dto/create-parish.dto';
import { UpdateParishDto } from '../../parishes/dto/update-parish.dto';

/** WTER-21: dioceses e paróquias da carga do território vieram com CEP vazio. */
describe('Edição de diocese e paróquia: CEP opcional', () => {
  const base = { name: 'X', address: 'Rua A', city: 'Ponta Grossa', state: 'PR' };

  it('PATCH com CEP vazio (só corrigindo o telefone) é válido', async () => {
    expect(await validate(plainToInstance(UpdateDioceseDto, { ...base, zipCode: '', phone: '(42) 3220-0000' }))).toHaveLength(0);
    expect(await validate(plainToInstance(UpdateParishDto, { ...base, zipCode: '', phone: '(42) 3220-0000' }))).toHaveLength(0);
  });

  it('as demais regras continuam (nome vazio recusado); o cadastro novo segue exigindo o CEP', async () => {
    const semNome = await validate(plainToInstance(UpdateDioceseDto, { name: '' }));
    expect(semNome.map((e) => e.property)).toEqual(['name']);

    const novaDiocese = await validate(plainToInstance(CreateDioceseDto, { ...base, zipCode: '' }));
    expect(novaDiocese.map((e) => e.property)).toEqual(['zipCode']);
    const novaParoquia = await validate(plainToInstance(CreateParishDto, { ...base, zipCode: '', dioceseId: 'd1' }));
    expect(novaParoquia.map((e) => e.property)).toEqual(['zipCode']);
  });
});
