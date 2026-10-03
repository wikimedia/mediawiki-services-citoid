'use strict';

/**
 * https://www.mediawiki.org/wiki/citoid
 *
 * Requests and sanity checks the response from PubMed's API
 */

class PubMedService {

	/**
	 * Constructor for PubMed Service object
	 *
	 * @param {Object} app Express app; contains logger, metrics, and configuration
	 */
	constructor( app ) {
		this.mailto = app.conf.mailto;
	}

	/**
	 * Requests a PubMed object using any supported identifier
	 *
	 * @param {string} identifier Valid PubMed identifier (DOI, PMID, PMCID with PMC prefix,
	 *                               Manuscript ID, versioned ID)
	 * @param {Object} request original request object
	 * @return {Promise} Promise for converted ID
	 */
	convert( identifier, request ) {
		if ( !identifier ) {
			return Promise.reject( 'No identifier in request' );
		}
		const escapedId = encodeURIComponent( identifier );
		// TODO: Make url configurable
		const url = 'https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/';
		const mailto = this.mailto || 'example@example.com'; // set default in case the config lacks it

		const qs = {
			tool: 'citoid',
			email: mailto,
			format: 'json',
			ids: escapedId
		};

		return request.issueRequest( {
			uri: url,
			qs,
			qsStringifyOptions: { // Prevent email from being URL encoded
				encode: false
			}
		} ).then( ( response ) => {

			const body = response.body;
			request.logger.log( 'debug', `PubMed query made for ids: ${ identifier }` );
			if ( body.status !== 'ok' ) {
				const message = `Unexpected status from PubMed API: ${ body.status }`;
				request.logger.log( 'warn', message );
				throw new Error( message );
			} else if ( body.records.length === 0 ) {
				const message = 'No records from PubMed API';
				request.logger.log( 'warn', message );
				throw new Error( message );
			} else {
				request.logger.log( 'trace', `Successful PubMed query made for ids: ${ identifier }` );
				return body;
			}
		}, ( error ) => {
			const message = `PubMed request failed for ids: ${ identifier }`;
			request.logger.upstreamResponse( 'warn', message, { error: error, uri: url } );
			throw new Error( message );
		} );
	}
}

module.exports = PubMedService;
