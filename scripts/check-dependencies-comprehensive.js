#!/usr/bin/env node

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// List of packages to check for
const packagesToCheck = [
  'angulartics2',
  '@ctrl/deluge',
  '@ctrl/golang-template',
  '@ctrl/magnet-link',
  '@ctrl/ngx-codemirror',
  '@ctrl/ngx-csv',
  '@ctrl/ngx-emoji-mart',
  '@ctrl/ngx-rightclick',
  '@ctrl/qbittorrent',
  '@ctrl/react-adsense',
  '@ctrl/shared-torrent',
  '@ctrl/tinycolor',
  '@ctrl/torrent-file',
  '@ctrl/transmission',
  '@ctrl/ts-base32',
  'encounter-playground',
  'json-rules-engine-simplified',
  'koa2-swagger-ui',
  '@nativescript-community/gesturehandler',
  '@nativescript-community/sentry',
  '@nativescript-community/text',
  '@nativescript-community/ui-collectionview',
  '@nativescript-community/ui-drawer',
  '@nativescript-community/ui-image',
  '@nativescript-community/ui-material-bottomsheet',
  '@nativescript-community/ui-material-core',
  '@nativescript-community/ui-material-core-tabs',
  'ngx-color',
  'ngx-toastr',
  'ngx-trend',
  'react-complaint-image',
  'react-jsonschema-form-conditionals',
  'react-jsonschema-form-extras',
  'rxnt-authentication',
  'rxnt-healthchecks-nestjs',
  'rxnt-kue',
  'swc-plugin-component-annotate',
  'ts-gaussian',
  '@crowdstrike/commitlint',
  '@crowdstrike/falcon-shoelace',
  '@crowdstrike/foundry-js',
  '@crowdstrike/glide-core',
  '@crowdstrike/logscale-dashboard',
  '@crowdstrike/logscale-file-editor',
  '@crowdstrike/logscale-parser-edit',
  '@crowdstrike/logscale-search',
  '@crowdstrike/tailwind-toucan-base'
];

// Function to check if yarn is available
function isYarnAvailable() {
  try {
    execSync('yarn --version', { stdio: 'ignore' });
    return true;
  } catch (error) {
    return false;
  }
}

// Function to check if npm is available
function isNpmAvailable() {
  try {
    execSync('npm --version', { stdio: 'ignore' });
    return true;
  } catch (error) {
    return false;
  }
}

// Function to get all package.json files in the project
function getAllPackageJsonFiles() {
  const packageFiles = [];
  
  // Root package.json
  const rootPackageJson = path.join(process.cwd(), 'package.json');
  if (fs.existsSync(rootPackageJson)) {
    packageFiles.push({ path: rootPackageJson, name: 'root', type: 'root' });
  }
  
  // Check for workspace packages
  const workspaceDir = path.join(process.cwd(), 'packages');
  if (fs.existsSync(workspaceDir)) {
    const packages = fs.readdirSync(workspaceDir, { withFileTypes: true })
      .filter(dirent => dirent.isDirectory())
      .map(dirent => {
        const pkgPath = path.join(workspaceDir, dirent.name, 'package.json');
        if (fs.existsSync(pkgPath)) {
          return { path: pkgPath, name: dirent.name, type: 'workspace' };
        }
        return null;
      })
      .filter(Boolean);
    
    packageFiles.push(...packages);
  }
  
  // Check for other common directories
  const commonDirs = ['apps', 'libs', 'src', 'components'];
  commonDirs.forEach(dir => {
    const dirPath = path.join(process.cwd(), dir);
    if (fs.existsSync(dirPath)) {
      const packages = fs.readdirSync(dirPath, { withFileTypes: true })
        .filter(dirent => dirent.isDirectory())
        .map(dirent => {
          const pkgPath = path.join(dirPath, dirent.name, 'package.json');
          if (fs.existsSync(pkgPath)) {
            return { path: pkgPath, name: dirent.name, type: dir };
          }
          return null;
        })
        .filter(Boolean);
      
      packageFiles.push(...packages);
    }
  });
  
  return packageFiles;
}

// Function to check packages in a single package.json
function checkPackagesInFile(packageJsonPath, packageName) {
  const results = [];
  
  try {
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    const allDeps = { 
      ...(packageJson.dependencies || {}), 
      ...(packageJson.devDependencies || {}),
      ...(packageJson.peerDependencies || {}),
      ...(packageJson.optionalDependencies || {})
    };
    
    packagesToCheck.forEach(pkg => {
      if (allDeps[pkg]) {
        // Determine dependency type
        let depType = 'unknown';
        if (packageJson.dependencies && packageJson.dependencies[pkg]) {
          depType = 'dependency';
        } else if (packageJson.devDependencies && packageJson.devDependencies[pkg]) {
          depType = 'devDependency';
        } else if (packageJson.peerDependencies && packageJson.peerDependencies[pkg]) {
          depType = 'peerDependency';
        } else if (packageJson.optionalDependencies && packageJson.optionalDependencies[pkg]) {
          depType = 'optionalDependency';
        }
        
        results.push({
          package: pkg,
          version: allDeps[pkg],
          location: packageName,
          type: 'direct',
          depType: depType
        });
      }
    });
    
  } catch (error) {
    console.error(`Error reading ${packageJsonPath}:`, error.message);
  }
  
  return results;
}

// Function to get dependency tree using yarn why
function getYarnWhyInfo() {
  const results = [];
  
  packagesToCheck.forEach(pkg => {
    try {
      const output = execSync(`yarn why ${pkg}`, { 
        encoding: 'utf8',
        cwd: process.cwd(),
        stdio: 'pipe'
      });
      
      // Parse yarn why output
      const lines = output.split('\n');
      let version = 'unknown';
      let reason = '';
      
      lines.forEach(line => {
        if (line.includes('=>') && line.includes(pkg)) {
          const match = line.match(new RegExp(`${pkg}@([^\\s]+)`));
          if (match) {
            version = match[1];
          }
        }
        if (line.includes('Reason:')) {
          reason = line.replace('Reason:', '').trim();
        }
      });
      
      if (version !== 'unknown') {
        results.push({
          package: pkg,
          version: version,
          location: 'yarn why',
          type: 'sub-dependency',
          reason: reason
        });
      }
    } catch (error) {
      // Package not found, which is expected for most packages
    }
  });
  
  return results;
}

// Function to get dependency tree using npm list
function getNpmDependencyTree() {
  const results = [];
  
  try {
    const output = execSync('npm list --depth=10 --json', { 
      encoding: 'utf8',
      cwd: process.cwd(),
      stdio: 'pipe'
    });
    
    const tree = JSON.parse(output);
    
    function searchDependencies(deps, parentPath = '') {
      if (!deps) return;
      
      for (const [packageName, packageInfo] of Object.entries(deps)) {
        const fullPath = parentPath ? `${parentPath} -> ${packageName}` : packageName;
        
        if (packagesToCheck.includes(packageName)) {
          results.push({
            package: packageName,
            version: packageInfo.version || 'unknown',
            location: fullPath,
            type: parentPath === '' ? 'direct' : 'sub-dependency'
          });
        }
        
        if (packageInfo.dependencies) {
          searchDependencies(packageInfo.dependencies, fullPath);
        }
      }
    }
    
    if (tree.dependencies) {
      searchDependencies(tree.dependencies);
    }
    
  } catch (error) {
    console.error('Error getting npm dependency tree:', error.message);
  }
  
  return results;
}

// Function to generate a detailed report
function generateReport(allResults) {
  const groupedResults = {};
  allResults.forEach(result => {
    if (!groupedResults[result.package]) {
      groupedResults[result.package] = [];
    }
    groupedResults[result.package].push(result);
  });
  
  console.log('\n📊 Detailed Report:\n');
  console.log('='.repeat(80));
  
  if (Object.keys(groupedResults).length === 0) {
    console.log('❌ None of the specified packages were found in the dependency tree.');
    console.log('='.repeat(80));
    return;
  }
  
  Object.entries(groupedResults).forEach(([packageName, instances]) => {
    console.log(`\n📦 ${packageName}`);
    console.log('-'.repeat(40));
    
    instances.forEach((instance, index) => {
      console.log(`\n  Instance ${index + 1}:`);
      console.log(`    Version: ${instance.version}`);
      console.log(`    Type: ${instance.type}`);
      console.log(`    Location: ${instance.location}`);
      
      if (instance.depType) {
        console.log(`    Dependency Type: ${instance.depType}`);
      }
      
      if (instance.reason) {
        console.log(`    Reason: ${instance.reason}`);
      }
    });
  });
  
  console.log('\n' + '='.repeat(80));
}

// Main function
function main() {
  console.log('🔍 Comprehensive Package Dependency Checker');
  console.log('='.repeat(50));
  console.log(`Looking for ${packagesToCheck.length} packages in the dependency tree...\n`);
  
  const allResults = [];
  
  // Check direct dependencies in all package.json files
  console.log('📦 Checking direct dependencies in package.json files...\n');
  const packageFiles = getAllPackageJsonFiles();
  
  if (packageFiles.length === 0) {
    console.log('❌ No package.json files found!');
    return;
  }
  
  packageFiles.forEach(pkgFile => {
    console.log(`  Checking ${pkgFile.name} (${pkgFile.type})...`);
    const results = checkPackagesInFile(pkgFile.path, pkgFile.name);
    results.forEach(result => {
      console.log(`    ✅ ${result.package}@${result.version} (${result.depType})`);
    });
    allResults.push(...results);
  });
  
  // Check sub-dependencies using package manager
  console.log('\n🌳 Checking sub-dependencies...\n');
  
  if (isYarnAvailable()) {
    console.log('  Using Yarn to check sub-dependencies...');
    const yarnResults = getYarnWhyInfo();
    yarnResults.forEach(result => {
      console.log(`    ✅ ${result.package}@${result.version} (sub-dependency)`);
    });
    allResults.push(...yarnResults);
  } else if (isNpmAvailable()) {
    console.log('  Using npm to check sub-dependencies...');
    const npmResults = getNpmDependencyTree();
    npmResults.forEach(result => {
      console.log(`    ✅ ${result.package}@${result.version} (sub-dependency)`);
    });
    allResults.push(...npmResults);
  } else {
    console.log('  ⚠️  Neither yarn nor npm available for sub-dependency checking');
  }
  
  // Generate detailed report
  generateReport(allResults);
  
  // Final statistics
  const totalFound = Object.keys(groupedResults).length;
  const totalRequested = packagesToCheck.length;
  const totalInstances = allResults.length;
  
  console.log(`\n📈 Final Statistics:`);
  console.log(`   Packages found: ${totalFound}/${totalRequested}`);
  console.log(`   Total instances: ${totalInstances}`);
  console.log(`   Package files checked: ${packageFiles.length}`);
  
  if (totalFound > 0) {
    console.log(`\n🎯 Found packages:`);
    Object.keys(groupedResults).forEach(pkg => {
      const instances = groupedResults[pkg];
      const versions = [...new Set(instances.map(i => i.version))];
      console.log(`   - ${pkg} (${versions.join(', ')})`);
    });
  }
  
  if (totalFound < totalRequested) {
    const notFound = packagesToCheck.filter(pkg => !groupedResults[pkg]);
    console.log(`\n❌ Not found packages (${notFound.length}):`);
    notFound.forEach(pkg => {
      console.log(`   - ${pkg}`);
    });
  }
  
  console.log('\n✨ Analysis complete!');
}

// Run the script
if (require.main === module) {
  main();
}

module.exports = { main, packagesToCheck };
