module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    transform: {
      '^.+\\.(ts|tsx)$': 'ts-jest',
    },
    moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
    // test.ts is a manual ts-node script (real lambda invocation), not a jest suite.
    testPathIgnorePatterns: ['/node_modules/', '/dist/', '<rootDir>/test.ts'],
  };
  