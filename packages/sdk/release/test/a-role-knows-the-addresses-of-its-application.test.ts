import { expect, test } from 'bun:test';
import { roleAddressEnvironment } from '../src/app/role-addresses.ts';

const api = { local: 'http://127.0.0.1:41000', public: 'https://api.example.com' };
const web = { local: 'http://127.0.0.1:41001', public: 'https://example.com' };

test('a role is told its own address and the addresses of every role that listens', () => {
  expect(roleAddressEnvironment('web', { api, web })).toEqual({
    PUBLIC_URL: 'https://example.com',
    WEB_URL: 'http://127.0.0.1:41001',
    WEB_PUBLIC_URL: 'https://example.com',
    API_URL: 'http://127.0.0.1:41000',
    API_PUBLIC_URL: 'https://api.example.com',
  });
});

test('a role nobody opens in a browser has no such address, and one that does not listen is told the others', () => {
  expect(roleAddressEnvironment('worker', { 'admin-api': { local: api.local } })).toEqual(
    {
      ADMIN_API_URL: 'http://127.0.0.1:41000',
    },
  );
});

test('two addresses under one name are refused by name', () => {
  expect(() => roleAddressEnvironment('api', { api, 'api-public': web })).toThrow(
    /^role-address-name-taken: role "api" and role "api-public" would both be told as API_PUBLIC_URL/,
  );
  expect(() => roleAddressEnvironment('api', { api, public: web })).toThrow(
    /told as PUBLIC_URL/,
  );
});
