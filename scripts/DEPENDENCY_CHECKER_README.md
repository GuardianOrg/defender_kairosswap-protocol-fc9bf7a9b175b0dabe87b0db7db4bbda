# Dependency Checker Scripts

This directory contains three Node.js scripts to check for specific packages in your npm/yarn dependency tree.

## Scripts Available

### 1. `check-dependencies-v2.js` (Recommended)
A comprehensive script that checks both direct dependencies and sub-dependencies.

**Features:**
- Checks all package.json files in the project (root + workspace packages)
- Searches for sub-dependencies using yarn or npm
- Provides clear output with package versions and locations
- Works with yarn workspaces

**Usage:**
```bash
node check-dependencies-v2.js
```

### 2. `check-dependencies-comprehensive.js`
The most detailed version with extensive reporting.

**Features:**
- All features of v2
- Detailed dependency type reporting (dependency, devDependency, peerDependency, optionalDependency)
- Uses `yarn why` for better sub-dependency analysis
- Generates a detailed report with all instances

**Usage:**
```bash
node check-dependencies-comprehensive.js
```

### 3. `check-dependencies.js`
The original version (kept for reference).

## Packages Being Checked

The scripts check for these 47 packages:

**Angular/UI Packages:**
- angulartics2
- @ctrl/* packages (deluge, golang-template, magnet-link, ngx-codemirror, etc.)
- ngx-color, ngx-toastr, ngx-trend

**React Packages:**
- @ctrl/react-adsense
- react-complaint-image
- react-jsonschema-form-*

**NativeScript Packages:**
- @nativescript-community/* packages

**Utility Packages:**
- encounter-playground
- json-rules-engine-simplified
- koa2-swagger-ui
- rxnt-* packages
- swc-plugin-component-annotate
- ts-gaussian

**CrowdStrike Packages:**
- @crowdstrike/* packages

## Output Format

The scripts provide:
- ✅ Found packages with versions and locations
- 📊 Summary statistics
- 🎯 List of found packages
- ❌ List of not found packages

## Requirements

- Node.js
- Either yarn or npm installed
- Scripts are executable (chmod +x already applied)

## Notes

- The scripts work with both yarn and npm
- They automatically detect and use the available package manager
- Works with yarn workspaces
- Searches both direct dependencies and sub-dependencies
- Provides version information for all found packages

## Example Output

```
🔍 Checking for specified packages in dependency tree...

Looking for 47 packages:

📦 Checking direct dependencies in package.json files...

Checking root (root)...
Checking hardhat (workspace)...
Checking nextjs (workspace)...

🌳 Checking sub-dependencies...

Using Yarn to check sub-dependencies...

📊 Summary:

❌ None of the specified packages were found in the dependency tree.
📈 Statistics:
   Found: 0/47 packages
   Total instances: 0
```
