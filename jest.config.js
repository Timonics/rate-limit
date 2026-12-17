/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  rootDir: '.',
  testMatch: ['<rootDir>/tests/**/*.spec.ts'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }],
  },
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/index.ts',
  ],
  coverageThreshold: {
    './src/domain/services/': {
      branches: 90,
      functions: 90,
      lines: 90,
      statements: 90,
    },
    './src/infrastructure/http/': {
      branches: 85,
      functions: 90,
      lines: 90,
      statements: 90,
    },
    './src/nestjs/': {
      branches: 80,
      functions: 85,
      lines: 85,
      statements: 85,
    },
    './src/infrastructure/stores/': {
      branches: 80,
      functions: 85,
      lines: 85,
      statements: 85,
    },
  },
};
