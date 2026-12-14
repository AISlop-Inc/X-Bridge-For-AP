import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import canonicalize from 'canonicalize';
import { base58btc } from 'multiformats/bases/base58';

export const integrityContext = 'https://w3id.org/security/data-integrity/v1';
export const multikeyContext = 'https://w3id.org/security/multikey/v1';

export function edKeys() {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const rawKey = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
    return {
        multibase: base58btc.encode(Buffer.concat([Buffer.from([0xed, 0x01]), rawKey])),
        signingKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    };
}

type Document = Record<string, unknown>;
export type Multikey = { id: string; type: string; controller: string; publicKeyMultibase: string };

// FEP-8b32: EdDSA-JCS signs the proof configuration and the unmodified JSON document.
function message(document: Document, options: Document) {
    const hash = (value: Document) => createHash('sha256').update(canonicalize(value)!).digest();
    return Buffer.concat([hash({ '@context': document['@context'], ...options }), hash(document)]);
}

export function signActivity(body: string, actor: string, signingKey: string) {
    const document = JSON.parse(body);
    document['@context'] = [document['@context'], integrityContext].flat();
    const options = {
        type: 'DataIntegrityProof',
        cryptosuite: 'eddsa-jcs-2022',
        verificationMethod: `${actor}#ed25519`,
        proofPurpose: 'assertionMethod',
        created: new Date().toISOString(),
    };
    const proofValue = base58btc.encode(sign(null, message(document, options), signingKey));
    return JSON.stringify({ ...document, proof: { ...options, proofValue } });
}

export function verifyActivity(body: string, sender: string, assertions: Multikey[] | Multikey) {
    const { proof, ...document } = JSON.parse(body);
    if (proof?.type !== 'DataIntegrityProof' || proof.cryptosuite !== 'eddsa-jcs-2022') return false;
    if (proof.proofPurpose !== 'assertionMethod' || document.actor !== sender) return false;
    const created = Date.parse(proof.created);
    if (!Number.isFinite(created) || Math.abs(Date.now() - created) > 300_000) return false;
    try {
        const publicKey = assertionKey(assertions, sender, proof.verificationMethod);
        if (!publicKey) return false;
        const { proofValue, ...options } = proof;
        return verify(null, message(document, options), publicKey, base58btc.decode(proofValue));
    } catch {
        return false;
    }
}

export function assertionKey(assertions: Multikey[] | Multikey, sender: string, id: string) {
    const keys = Array.isArray(assertions) ? assertions : [assertions];
    const key = keys.find(k => k?.id === id && k?.type === 'Multikey' && k.controller === sender);
    if (!key || !id.startsWith(`${sender}#`)) return null;
    const bytes = base58btc.decode(key.publicKeyMultibase);
    if (bytes.length !== 34 || bytes[0] !== 0xed || bytes[1] !== 1) return null;
    return createPublicKey({
        format: 'jwk',
        key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(bytes.subarray(2)).toString('base64url') },
    });
}
