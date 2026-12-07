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
        results.push({
          package: pkg,
          version: allDeps[pkg],
          location: packageName,
          type: 'direct'
        });
      }
    });
    
  } catch (error) {
    console.error(`Error reading ${packageJsonPath}:`, error.message);
  }
  
  return results;
}

// Function to get dependency tree using yarn list
function getYarnDependencyTree() {
  try {
    console.log('Getting yarn dependency tree...');
    const output = execSync('yarn list --pattern="' + packagesToCheck.join('|') + '" --json', { 
      encoding: 'utf8',
      cwd: process.cwd(),
      stdio: 'pipe'
    });
    
    return output;
  } catch (error) {
    // Yarn list might fail if no packages are found, which is expected
    return '';
  }
}

// Function to get dependency tree using npm list
function getNpmDependencyTree() {
  try {
    console.log('Getting npm dependency tree...');
    const output = execSync('npm list --depth=10 --json', { 
      encoding: 'utf8',
      cwd: process.cwd(),
      stdio: 'pipe'
    });
    
    return output;
  } catch (error) {
    console.error('Error getting npm dependency tree:', error.message);
    return '';
  }
}

// Function to parse yarn output and find packages
function parseYarnOutput(output) {
  const results = [];
  
  if (!output.trim()) return results;
  
  const lines = output.split('\n').filter(line => line.trim());
  
  lines.forEach(line => {
    try {
      const data = JSON.parse(line);
      if (data.type === 'tree' && data.data && data.data.trees) {
        data.data.trees.forEach(tree => {
          if (tree.name && packagesToCheck.includes(tree.name)) {
            results.push({
              package: tree.name,
              version: tree.children ? tree.children[0]?.name || 'unknown' : 'unknown',
              location: 'yarn tree',
              type: 'sub-dependency'
            });
          }
        });
      }
    } catch (e) {
      // Skip invalid JSON lines
    }
  });
  
  return results;
}

// Function to parse npm output and find packages
function parseNpmOutput(output) {
  const results = [];
  
  try {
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
    console.error('Error parsing npm output:', error.message);
  }
  
  return results;
}

// Main function
function main() {
  console.log('🔍 Checking for specified packages in dependency tree...\n');
  console.log(`Looking for ${packagesToCheck.length} packages:\n`);
  
  const allResults = [];
  
  // Check direct dependencies in all package.json files
  console.log('📦 Checking direct dependencies in package.json files...\n');
  const packageFiles = getAllPackageJsonFiles();
  
  packageFiles.forEach(pkgFile => {
    console.log(`Checking ${pkgFile.name} (${pkgFile.type})...`);
    const results = checkPackagesInFile(pkgFile.path, pkgFile.name);
    results.forEach(result => {
      console.log(`  ✅ ${result.package}@${result.version} (${result.location})`);
    });
    allResults.push(...results);
  });
  
  // Check sub-dependencies using package manager
  console.log('\n🌳 Checking sub-dependencies...\n');
  
  let subDependencyResults = [];
  
  if (isYarnAvailable()) {
    console.log('Using Yarn to check sub-dependencies...');
    const yarnOutput = getYarnDependencyTree();
    subDependencyResults = parseYarnOutput(yarnOutput);
  } else if (isNpmAvailable()) {
    console.log('Using npm to check sub-dependencies...');
    const npmOutput = getNpmDependencyTree();
    subDependencyResults = parseNpmOutput(npmOutput);
  } else {
    console.log('⚠️  Neither yarn nor npm available for sub-dependency checking');
  }
  
  // Add sub-dependency results
  subDependencyResults.forEach(result => {
    console.log(`  ✅ ${result.package}@${result.version} (${result.location})`);
  });
  
  allResults.push(...subDependencyResults);
  
  // Group results by package
  const groupedResults = {};
  allResults.forEach(result => {
    if (!groupedResults[result.package]) {
      groupedResults[result.package] = [];
    }
    groupedResults[result.package].push(result);
  });
  
  // Display summary
  console.log('\n📊 Summary:\n');
  
  if (Object.keys(groupedResults).length === 0) {
    console.log('❌ None of the specified packages were found in the dependency tree.');
  } else {
    Object.entries(groupedResults).forEach(([packageName, instances]) => {
      console.log(`📦 ${packageName}:`);
      instances.forEach(instance => {
        const typeFlag = instance.type === 'direct' ? ' (DIRECT)' : ' (sub-dependency)';
        console.log(`  ✅ Version: ${instance.version}${typeFlag}`);
        console.log(`     Location: ${instance.location}`);
      });
      console.log('');
    });
  }
  
  // Final statistics
  const totalFound = Object.keys(groupedResults).length;
  const totalRequested = packagesToCheck.length;
  
  console.log(`📈 Statistics:`);
  console.log(`   Found: ${totalFound}/${totalRequested} packages`);
  console.log(`   Total instances: ${allResults.length}`);
  
  if (totalFound > 0) {
    console.log(`\n🎯 Found packages:`);
    Object.keys(groupedResults).forEach(pkg => {
      console.log(`   - ${pkg}`);
    });
  }
  
  if (totalFound < totalRequested) {
    const notFound = packagesToCheck.filter(pkg => !groupedResults[pkg]);
    console.log(`\n❌ Not found packages:`);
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
