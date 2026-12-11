// Makes the RSA key AgentPay402 signs its Crossmint login JWT with (Bring Your Own Auth, custom JWT).
// Prints the private key as one base64 line for the AGENTPAY_JWT_PRIVATE_KEY environment variable. Run it on your
// own computer and paste the line into Vercel only: it is a secret and never goes into the repository.
// Its public half is served at /.well-known/jwks.json once the variable is set.
import { generateKeyPairSync } from "node:crypto";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
process.stdout.write(Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64") + "\n");
