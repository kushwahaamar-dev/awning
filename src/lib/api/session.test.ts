import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { beforeEach, expect, test, vi } from "vitest";
import { SESSION_HEADER, sessionMessage } from "./session-message";

// The stubbed node: counts every RPC request and answers eth_call the way the signature verifier would.
const rpc = vi.hoisted(() => ({ calls: [] as string[], verifierSaysValid: false }));

vi.mock("../chain/server", async () => {
  const { createPublicClient, custom } = await import("viem");
  const { chain } = await import("../chain/config");
  const transport = custom({
    async request({ method }) {
      rpc.calls.push(method);
      if (method === "eth_call") return rpc.verifierSaysValid ? "0x01" : "0x00";
      throw new Error(`unexpected RPC method ${method}`);
    },
  });
  return { publicClient: createPublicClient({ chain, transport }) };
});

const { Unauthorized, requireOwner } = await import("./session");

const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;

async function request(account: ReturnType<typeof privateKeyToAccount>, { expires = inAnHour(), signWith = account, message = sessionMessage(account.address, expires) } = {}) {
  const signature = await signWith.signMessage({ message });
  const header = btoa(JSON.stringify({ owner: account.address, expires, signature }));
  return new Request("http://localhost/api/account", { headers: { [SESSION_HEADER]: header } });
}

const device = () => privateKeyToAccount(generatePrivateKey());

beforeEach(() => {
  rpc.calls = [];
  rpc.verifierSaysValid = false;
});

test("a valid signature from an ordinary key is accepted without an RPC call", async () => {
  const owner = device();
  rpc.verifierSaysValid = true;
  await expect(requireOwner(await request(owner), owner.address)).resolves.toBeUndefined();
  expect(rpc.calls).toEqual([]);
});

test("a signature by a different key is rejected", async () => {
  const owner = device();
  await expect(requireOwner(await request(owner, { signWith: device() }), owner.address)).rejects.toThrow(Unauthorized);
});

test("a tampered message is rejected", async () => {
  const owner = device();
  const expires = inAnHour();
  const req = await request(owner, { expires, message: sessionMessage(owner.address, expires + 60) });
  await expect(requireOwner(req, owner.address)).rejects.toThrow(Unauthorized);
});

test("an expired session is rejected before any RPC call", async () => {
  const owner = device();
  const req = await request(owner, { expires: Math.floor(Date.now() / 1000) - 10 });
  await expect(requireOwner(req, owner.address)).rejects.toThrow("expired");
  expect(rpc.calls).toEqual([]);
});

test("a malformed signature is rejected", async () => {
  const owner = device();
  const expires = inAnHour();
  for (const signature of ["not hex", "0x1234", `0x${"00".repeat(65)}`]) {
    const header = btoa(JSON.stringify({ owner: owner.address, expires, signature }));
    const req = new Request("http://localhost/api/account", { headers: { [SESSION_HEADER]: header } });
    await expect(requireOwner(req, owner.address)).rejects.toThrow(Unauthorized);
  }
});

test("a smart-contract owner still goes through the RPC check", async () => {
  // A contract account's signature is not an ECDSA signature by its own address; only the chain can vouch for it.
  const contractAccount = device();
  const req = await request(contractAccount, { signWith: device() });
  rpc.verifierSaysValid = true;
  await expect(requireOwner(req, contractAccount.address)).resolves.toBeUndefined();
  expect(rpc.calls).toEqual(["eth_call"]);

  rpc.calls = [];
  rpc.verifierSaysValid = false;
  await expect(requireOwner(req, contractAccount.address)).rejects.toThrow(Unauthorized);
  expect(rpc.calls).toEqual(["eth_call"]);
});
