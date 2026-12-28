import addFormats from 'ajv-formats';
import Ajv2020 from 'ajv/dist/2020.js';
import openApiDocument from '../../openapi/openapi.json' with { type: 'json' };
import { FakeModem } from './fake-modem.ts';

/** The JSON body of a successful GET as the bundled spec declares it, compiled into a validator. */
function compileResponseValidator(path: '/integrations' | '/topics' | '/whoami') {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    // The whole document is the schema's root, so a `$ref` into `#/components` resolves.
    ajv.addSchema({ ...openApiDocument, $id: 'openapi' });
    const pointer = `/paths/${path.replaceAll('/', '~1')}/get/responses/200/content/application~1json/schema`;
    return ajv.compile({ $ref: `openapi#${pointer}` });
}

// Every suite trusts the fake to answer as the API does. The spec the CLI ships is what holds it to that.
describe('the fake Modem API against the bundled OpenAPI spec', () => {
    const readAsApiKey = async (fake: FakeModem, path: string) =>
        (await fake.fetch(`https://api.modem.dev/v1${path}`, { headers: { Authorization: `Bearer ${fake.apiKey}` } })).json();

    it.each(['/integrations', '/topics', '/whoami'] as const)('answers GET %s as the spec declares', async (path) => {
        const validate = compileResponseValidator(path);

        validate(await readAsApiKey(new FakeModem(), path));

        expect(validate.errors).toBeNull();
    });

    it('lists integrations in every state as the spec declares', async () => {
        const fake = new FakeModem();
        fake.connectIntegration('slack');
        for (const row of fake.integrations) {
            if (row.slug === 'slack') row.healthIssues = [{ code: 'token_expired', message: 'Token expired', severity: 'error' }];
            if (row.slug === 'linear') Object.assign(row, { state: 'available', connectUrl: undefined, events7d: null });
        }
        const validate = compileResponseValidator('/integrations');

        validate(await readAsApiKey(fake, '/integrations'));

        expect(validate.errors).toBeNull();
        expect(fake.integrations.map((row) => row.state).sort()).toEqual(['available', 'connected', 'locked']);
    });
});
