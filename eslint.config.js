'use strict';

const { defineConfig, globalIgnores } = require( 'eslint/config' );
const wikimedia = require( 'eslint-config-wikimedia/flat' );

module.exports = defineConfig( [
	globalIgnores( [ 'coverage/' ] ),
	{
		extends: [ wikimedia( 'server' ) ],
		rules: {
			camelcase: [ 'error', { properties: 'never' } ],
			'no-underscore-dangle': 'off',
			'no-unused-vars': [ 'error', { args: 'none' } ],
			'unicorn/no-useless-promise-resolve-reject': 'off'
		},
		settings: {
			jsdoc: {
				preferredTypes: {
					Application: 'Application',
					Citation: 'Citation',
					CitoidRequest: 'CitoidRequest',
					Request: 'Request',
					Router: 'Router',
					ServiceRunner: 'ServiceRunner'
				}
			}
		}
	},
	{
		files: [ 'test/**/*.js' ],
		extends: [ wikimedia( 'mocha' ) ],
		rules: {
			'no-console': 'off',
			'no-shadow': 'off',
			'max-len': 'off'
		}
	}
] );
