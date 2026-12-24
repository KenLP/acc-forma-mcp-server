import { describe, it, expect } from 'vitest';
import {
  toAdminCompany,
  toAdminProject,
  toAdminUser,
  userPagination,
} from '../../../src/apis/admin.js';

// Row shapes copied from the live APIs (2026-11-06), values replaced.

describe('toAdminUser — HQ account-user row (snake_case)', () => {
  const row = {
    id: '11111111-2222-3333-4444-555555555555',
    uid: 'ABCD1234EFGH',
    email: 'someone@example.com',
    name: 'Some One',
    first_name: 'Some',
    last_name: 'One',
    role: 'project_admin',
    status: 'active',
    company_id: 'c-1',
    company_name: 'Example Co',
    default_role: 'BIM Manager',
    default_role_id: 'r-1',
    access_level: 'project_admin',
    phone: '',
  };

  it('maps the snake_case fields and exposes uid as the Autodesk id', () => {
    expect(toAdminUser(row)).toEqual({
      id: '11111111-2222-3333-4444-555555555555',
      autodeskId: 'ABCD1234EFGH',
      email: 'someone@example.com',
      name: 'Some One',
      firstName: 'Some',
      lastName: 'One',
      roleId: 'r-1',
      roleName: 'BIM Manager',
      accessLevel: 'project_admin',
      status: 'active',
      companyId: 'c-1',
      companyName: 'Example Co',
    });
  });

  it('leaves out what the row does not carry (a member who never signed in)', () => {
    const user = toAdminUser({ id: 'u-2', email: 'new@example.com', name: '', status: 'not_invited', uid: null });
    expect(user).toEqual({ id: 'u-2', email: 'new@example.com', name: '', status: 'not_invited' });
    expect('autodeskId' in user).toBe(false);
  });
});

describe('userPagination — a bare array reports no total', () => {
  it('a full page may be followed by another', () => {
    expect(userPagination(100, 200, 100)).toEqual({ limit: 100, offset: 200, hasMore: true, nextOffset: 300 });
  });

  it('a short or empty page is the last', () => {
    expect(userPagination(100, 200, 37)).toEqual({ limit: 100, offset: 200, hasMore: false, nextOffset: null });
    expect(userPagination(100, 300, 0)).toEqual({ limit: 100, offset: 300, hasMore: false, nextOffset: null });
  });
});

describe('toAdminCompany — Construction Admin row', () => {
  it('renames trade and reads the place from the first address that names one', () => {
    const company = toAdminCompany({
      id: 'c-1',
      name: 'Example Co',
      trade: 'Architecture',
      websiteUrl: 'https://example.com',
      addresses: [
        { type: 'billing', addressLine1: '1 Street', city: null, country: null },
        { type: 'main', addressLine1: '2 Street', city: 'Ho Chi Minh City', country: 'VN' },
      ],
      projectSize: 4,
    });
    expect(company).toEqual({
      id: 'c-1',
      name: 'Example Co',
      tradeType: 'Architecture',
      city: 'Ho Chi Minh City',
      country: 'VN',
      websiteUrl: 'https://example.com',
    });
  });

  it('accepts a row with no trade and no address', () => {
    expect(toAdminCompany({ id: 'c-2', name: 'Bare', trade: null, addresses: [] })).toEqual({ id: 'c-2', name: 'Bare' });
  });
});

describe('toAdminProject — Construction Admin row', () => {
  it('keeps the reported fields and drops the rest of the row', () => {
    const project = toAdminProject({
      id: 'p-1',
      accountId: 'a-1',
      name: 'Sample Project',
      status: 'active',
      type: 'Office',
      startDate: '2026-01-01',
      endDate: null,
      jobNumber: 'J-7',
      addressLine1: '',
      city: 'Hanoi',
      country: 'VN',
      products: [{ key: 'docs' }, { key: 'build' }],
      memberCount: 12,
      imageUrl: 'https://example.com/i.png',
    });
    expect(project).toEqual({
      id: 'p-1',
      name: 'Sample Project',
      status: 'active',
      type: 'Office',
      startDate: '2026-01-01',
      jobNumber: 'J-7',
      city: 'Hanoi',
      country: 'VN',
    });
  });
});
