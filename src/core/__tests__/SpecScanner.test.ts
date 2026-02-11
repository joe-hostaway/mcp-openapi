import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ISpecProcessor } from '../interfaces/ISpecProcessor';
import { SpecScanResult } from '../interfaces/ISpecScanner';
import { DefaultSpecScanner } from '../SpecScanner';

// Only mock the processor since we want to test actual file scanning
vi.mock('@apidevtools/json-schema-ref-parser', () => ({
  default: {
    dereference: vi.fn().mockImplementation(async (spec) => spec),
  },
}));

describe('DefaultSpecScanner', () => {
  let specScanner: DefaultSpecScanner;
  let mockSpecProcessor: ISpecProcessor;
  let testDataPath: string;

  beforeEach(() => {
    mockSpecProcessor = {
      process: vi.fn().mockImplementation(async (spec) => spec),
    };
    specScanner = new DefaultSpecScanner(mockSpecProcessor);
    testDataPath = path.join(process.cwd(), 'test/data');
  });

  describe('scan', () => {
    it('should scan all OpenAPI specifications in the test/data directory', async () => {
      // First, get all JSON and YAML files from the directory
      const allFiles = await fs.readdir(testDataPath);
      
      // Verify test files exist
      const invalidFiles = ['invalid.txt', 'invalid.yaml'];
      for (const invalidFile of invalidFiles) {
        expect(allFiles).toContain(invalidFile);
      }

      // Scan the directory using SpecScanner
      const results: SpecScanResult[] = [];
      for await (const result of specScanner.scan(testDataPath)) {
        results.push(result);
      }

      // Verify .txt files are not in results (invalid file type)
      const txtResult = results.find(r => r.filename === 'invalid.txt');
      expect(txtResult, 'Text files should not be processed').toBeUndefined();

      // Invalid YAML should be in results but with error and not processed
      const invalidYamlResult = results.find(r => r.filename === 'invalid.yaml');
      expect(invalidYamlResult).toBeDefined();
      expect(invalidYamlResult?.error).toBeDefined();
      expect(invalidYamlResult?.spec).toEqual({});
      
      // Get valid results (those without errors)
      const validResults = results.filter(r => !r.error);

      // Find and verify the petstore spec (with x-spec-id)
      const petstoreSpec = validResults.find(r => r.filename === 'petstore-swagger2.json');
      expect(petstoreSpec).toBeDefined();
      expect(petstoreSpec?.specId).toBe('petstore-swagger2');
      
      // Verify Swagger 2.0 was converted to OpenAPI 3.0
      const convertedSpec = petstoreSpec?.spec;
      expect(convertedSpec).toHaveProperty('openapi', '3.0.0');
      expect(convertedSpec).not.toHaveProperty('swagger');
      expect(convertedSpec).not.toHaveProperty('definitions');
      expect(convertedSpec).toHaveProperty('components.schemas.Pet');
      
      // Verify the converted spec structure
      expect(convertedSpec?.paths?.['/pets']?.get).toMatchObject({
        operationId: 'findPets',
        responses: {
          '200': {
            description: 'A list of pets.',
            content: expect.any(Object)
          }
        }
      });
      
      // Find and verify the basic API spec (without x-spec-id)
      const basicSpec = validResults.find(r => r.filename === 'basic-api.json');
      expect(basicSpec).toBeDefined();
      expect(basicSpec?.specId).toBe('basic-api.json'); // Should use filename as fallback
      
      // Verify only valid specs were processed
      expect(mockSpecProcessor.process).toHaveBeenCalledTimes(validResults.length);
      
      // Verify processor was not called for invalid specs
      for (const result of results) {
        if (result.error) {
          expect(mockSpecProcessor.process).not.toHaveBeenCalledWith(result.spec);
        }
      }
    });
  });

  describe('recursive scanning', () => {
    let tmpDir: string;

    const minimalSpec = JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'Nested API', version: '1.0.0' },
      paths: {},
    });

    const minimalSpecWithId = JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'Custom ID API', version: '1.0.0', 'x-spec-id': 'my-custom-id' },
      paths: {},
    });

    beforeAll(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'spec-scanner-test-'));
      // Create nested directory structure
      await fs.mkdir(path.join(tmpDir, 'payments'), { recursive: true });
      await fs.mkdir(path.join(tmpDir, 'users', 'v2'), { recursive: true });
      await fs.mkdir(path.join(tmpDir, '.hidden'), { recursive: true });
      await fs.mkdir(path.join(tmpDir, '_dereferenced'), { recursive: true });
      await fs.mkdir(path.join(tmpDir, 'node_modules', 'pkg'), { recursive: true });

      // Top-level spec
      await fs.writeFile(path.join(tmpDir, 'root-api.json'), minimalSpec);
      // Nested specs
      await fs.writeFile(path.join(tmpDir, 'payments', 'stripe.yaml'),
        'openapi: "3.0.0"\ninfo:\n  title: Stripe API\n  version: "1.0.0"\npaths: {}\n');
      await fs.writeFile(path.join(tmpDir, 'users', 'v2', 'api.json'), minimalSpecWithId);
      // Specs in dirs that should be skipped
      await fs.writeFile(path.join(tmpDir, '.hidden', 'secret.json'), minimalSpec);
      await fs.writeFile(path.join(tmpDir, '_dereferenced', 'cached.json'), minimalSpec);
      await fs.writeFile(path.join(tmpDir, 'node_modules', 'pkg', 'spec.json'), minimalSpec);
      // Non-spec file in nested dir
      await fs.writeFile(path.join(tmpDir, 'payments', 'README.md'), '# Payments');
    });

    afterAll(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('should discover specs in nested subdirectories', async () => {
      const results: SpecScanResult[] = [];
      for await (const result of specScanner.scan(tmpDir)) {
        results.push(result);
      }

      const filenames = results.map(r => r.filename);
      expect(filenames).toContain('root-api.json');
      expect(filenames).toContain(path.join('payments', 'stripe.yaml'));
      expect(filenames).toContain(path.join('users', 'v2', 'api.json'));
    });

    it('should use relative path as specId fallback for nested specs', async () => {
      const results: SpecScanResult[] = [];
      for await (const result of specScanner.scan(tmpDir)) {
        results.push(result);
      }

      const stripeResult = results.find(r => r.filename === path.join('payments', 'stripe.yaml'));
      expect(stripeResult).toBeDefined();
      expect(stripeResult?.specId).toBe(path.join('payments', 'stripe.yaml'));
    });

    it('should use x-spec-id when present in nested specs', async () => {
      const results: SpecScanResult[] = [];
      for await (const result of specScanner.scan(tmpDir)) {
        results.push(result);
      }

      const customIdResult = results.find(r => r.filename === path.join('users', 'v2', 'api.json'));
      expect(customIdResult).toBeDefined();
      expect(customIdResult?.specId).toBe('my-custom-id');
    });

    it('should skip hidden, underscore-prefixed, and node_modules directories', async () => {
      const results: SpecScanResult[] = [];
      for await (const result of specScanner.scan(tmpDir)) {
        results.push(result);
      }

      const filenames = results.map(r => r.filename);
      // Should NOT contain specs from skipped dirs
      expect(filenames).not.toContain(path.join('.hidden', 'secret.json'));
      expect(filenames).not.toContain(path.join('_dereferenced', 'cached.json'));
      expect(filenames).not.toContain(path.join('node_modules', 'pkg', 'spec.json'));
    });

    it('should skip non-spec files in nested directories', async () => {
      const results: SpecScanResult[] = [];
      for await (const result of specScanner.scan(tmpDir)) {
        results.push(result);
      }

      const filenames = results.map(r => r.filename);
      expect(filenames).not.toContain(path.join('payments', 'README.md'));
    });
  });
}); 