'use strict';

/**
 * Handles requests to the citoid service
 */

/* Import Modules */
const urlParse = require( 'url' );

/* Import Local Modules */
const Citation = require( './Citation.js' );
const CitoidError = require( './CitoidError.js' );
const cRef = require( './translators/crossRef.js' );
const CrossRefService = require( './external-apis/CrossRefService.js' );
const { Exporter, fixWebsiteTitle, fixAccessDate } = require( './Exporter.js' );
const idMatchingUtils = require( './utils/idMatchingUtils.js' );
const PubMedService = require( './external-apis/PubMedService.js' );
const Scraper = require( './Scraper.js' ).Scraper;
const Translator = require( './Translator.js' );
const unshorten = require( './utils/unshorten.js' );
const WaybackMachine = require( './external-apis/WaybackMachine.js' );
const ZoteroService = require( './ZoteroService.js' );
const { getContentTypeFromResponse, getURLObjectFromString } = require( './utils/util' );
const { getDomain } = require( 'tldts' );

const doiScrapeTimeout = 15 * 1000;

class CitoidService {

	/**
	 * Constructor for CitoidService object
	 *
	 * @param {Object} app Express object containing logger, stats, conf
	 */
	constructor( app ) {

		this.stats = app.metrics;
		this.conf = app.conf;

		this.constructMetrics( app.metrics );

		// Only create zoteroService if configured to
		if ( this.conf.zotero ) {
			this.zoteroService = new ZoteroService( app );
		}

		// Exports internal format (zotero) to other formats (i.e., mediawiki)
		this.exporter = new Exporter( app );
		// Provides translation functions for following Objs
		this.translator = new Translator( app );
		// Loads html and scrapes it
		this.scraper = new Scraper( app, this.translator, this.exporter );

		this.crossRefService = new CrossRefService( app );
		this.pubMedService = new PubMedService( app );

		if ( this.conf.wayback ) {
			this.waybackService = new WaybackMachine( app );
		}

		// Only create circular references for zoteroService if configured to
		if ( this.conf.zotero ) {
			this.zoteroService.exporter = this.exporter;
			this.exporter.zoteroService = this.zoteroService;
		}

	}

	/**
	 * Constructor for metrics
	 *
	 * @param {Object} metrics service-runner metrics object
	 */
	constructMetrics( metrics ) {

		metrics.apiuseragent = metrics.makeMetric( {
			type: 'Counter',
			name: 'apiuseragent',
			prometheus: {
				name: 'citoid_api_user_agent_total',
				help: 'number of requests by api user agent type',
				staticLabels: metrics.getServiceLabel()
			},
			labels: {
				names: [ 'type', 'status' ]
			}
		} );

		metrics.format = metrics.makeMetric( {
			type: 'Counter',
			name: 'format',
			prometheus: {
				name: 'citoid_format_parameter_total',
				help: 'number of requests by format requested',
				staticLabels: metrics.getServiceLabel()
			},
			labels: {
				names: [ 'format' ]
			}
		} );

		metrics.input = metrics.makeMetric( {
			type: 'Counter',
			name: 'input',
			prometheus: {
				name: 'citoid_input_type_total',
				help: 'number of requests by input type requested',
				staticLabels: metrics.getServiceLabel()
			},
			labels: {
				names: [ 'input' ]
			}
		} );

		metrics.zotero = {};
		metrics.zotero.req = metrics.makeMetric( {
			type: 'Counter',
			name: 'zotero.req',
			prometheus: {
				name: 'citoid_zotero_requests_total',
				help: 'number of requests to zotero by zotero response',
				staticLabels: metrics.getServiceLabel()
			},
			labels: {
				names: [ 'status' ]
			}
		} );

		metrics.zotero.req.error = metrics.makeMetric( {
			type: 'Counter',
			name: 'zotero.req.error',
			prometheus: {
				name: 'citoid_zotero_requests_errors_total',
				help: 'number of zotero errors',
				staticLabels: metrics.getServiceLabel()
			}
		} );

	}

	/**
	 * Records the detected input type in metrics and on the express
	 * request object for use in the router latency histogram
	 *
	 * @param {CitoidRequest} cr
	 * @param {string} input input type detected from the search string
	 */
	recordInputType( cr, input ) {
		this.stats.input.increment( 1, [ input ] );
		cr.request.inputType = input;
	}

	/**
	 * Requests to the citoid service
	 *
	 * @param {CitoidRequest} cr
	 * @return {Promise<CitoidRequest>}
	 */
	request( cr ) {
		return this.addResponseFunction( cr ).then(
			( crInner ) => Promise.allSettled( crInner.getResults )
				.then( cr.fillBody.bind( cr ), cr.fillBody.bind( cr ) ), cr.fillBody.bind( cr )
		).catch( ( e ) => {
			cr.logger.log( 'warn/citoidRequest', e );
		} );
	}

	/**
	 * Promise for adding correct response function given input type
	 *
	 * @param {CitoidRequest} cr CitoidRequest with new functions added to getResults Array
	 * @return {Promise<CitoidRequest>} Promise for modified CitoidRequest object from input
	 */
	addResponseFunction( cr ) {
		const logger = cr.logger;
		const zotero = this.conf.zotero;
		const search = cr.search;
		const lowerSearch = search.toLowerCase();

		let citation;
		let idValue;

		logger.log( 'trace/CitoidService', 'Adding response function' );

		if ( cr.format ) {
			this.stats.format.increment( 1, [ cr.format ] ); // Record requested format statistics
		} else {
			return Promise.reject( 'No format in citoid request' );
		}

		const parsedURL = getURLObjectFromString( search );
		let url = parsedURL ? urlParse.format( parsedURL ) : '';

		/* Regex Matches */
		// Look for DOI in URL with query string removed or original search parameter
		const matchDOI = idMatchingUtils.extractDOI( url ) ||
			idMatchingUtils.extractDOI( lowerSearch );
		const matchHTTP = idMatchingUtils.extractHTTP( search );
		const matchQID = idMatchingUtils.extractQID( search );
		const matchPMCID = idMatchingUtils.extractPMCID( search );
		const matchPMCURLs = idMatchingUtils.extractPMCURLs( search );
		const matchPMIDURLs = idMatchingUtils.extractPMIDURLs( search );
		const matchWWW = idMatchingUtils.extractWWW( search );
		const matchURI = idMatchingUtils.extractURI( search );

		if ( matchDOI ) {
			cr.doi = matchDOI;
		}

		if ( matchPMCURLs ) {
			logger.log( 'trace/CitoidService', 'PMC URL detected' );
			citation = new Citation( 'pmcid', matchPMCURLs[ 1 ] || matchPMCURLs[ 2 ] ); // 1 is full url, pmc is in either 1 or 2 depending
			cr.response.citations.push( citation );
			cr.getResults.push( this.requestFromPM( citation, cr ) );
			this.recordInputType( cr, 'multiple' ); // Handled as pmc but user entered as url, so record as multiple
			return Promise.resolve( cr );
		}

		if ( matchPMIDURLs ) {
			logger.log( 'trace/CitoidService', 'PubMed URL detected' );
			citation = new Citation( 'pmid', matchPMIDURLs[ 1 ] || matchPMIDURLs[ 2 ] );
			cr.response.citations.push( citation );
			cr.getResults.push( this.requestFromPM( citation, cr ) );
			this.recordInputType( cr, 'multiple' ); // Handled as pmid but user entered url, so record as multiple
			return Promise.resolve( cr );
		}

		if ( matchHTTP || matchWWW ) {
			idValue = matchHTTP ? encodeURI( matchHTTP ) : `http://${ encodeURI( matchWWW ) }`;
			logger.log( 'trace/CitoidService', 'Found URI' );
			citation = new Citation( 'url', idValue );
			cr.response.citations.push( citation );
			cr.getResults.push( this.requestFromURL( citation, cr ) );
			this.recordInputType( cr, 'url' );
			return Promise.resolve( cr );
		}

		if ( matchDOI ) {
			logger.log( 'trace/CitoidService', 'DOI detected' );
			citation = new Citation( 'doi', matchDOI );
			cr.response.citations.push( citation );
			cr.getResults.push( this.requestFromDOI( citation, cr ) );
			this.recordInputType( cr, 'doi' );
			return Promise.resolve( cr );
		}

		if ( matchQID ) {
			logger.log( 'trace/CitoidService', 'QID detected' );
			const wikidataURL = `https://www.wikidata.org/wiki/${ matchQID }`;
			citation = new Citation( 'url', wikidataURL );
			citation.qid = matchQID.toUpperCase();
			cr.response.citations.push( citation );
			cr.getResults.push( this.requestFromURL( citation, cr ) );
			this.recordInputType( cr, 'qid' );
			return Promise.resolve( cr );
		}

		if ( matchPMCID ) {
			logger.log( 'trace/CitoidService', 'PMCID detected' );
			citation = new Citation( 'pmcid', matchPMCID );
			cr.response.citations.push( citation );
			cr.getResults.push( this.requestFromPM( citation, cr ) );
			this.recordInputType( cr, 'pmcid' );
			return Promise.resolve( cr );
		}

		const reISBN = /((?:978[--– ])?[0-9][0-9--– ]{10}[--– ][0-9xX])|((?:978)?[0-9]{9}[0-9Xx])/g;
		if ( reISBN.test( search ) ) {
			if ( zotero ) { // Enable isbn usage
				const reDash = /[-–]+/g;
				// Original isbn match is too lenient; this gets actual isbn more
				// accurately by cleaning out non-numerical characters
				const reISBN2 = /((97[8-9] ?)[0-9]{10}|[0-9]{9}[0-9xX])/g;
				const value = search.trim().replace( reDash, '' );
				const match = value.match( reISBN2 );
				if ( match ) {
					logger.log( 'trace/CitoidService', 'ISBN detected' );
					let matchISBN2 = match[ 0 ];
					// Remove any spaces (e.g. 978 0810935310)
					matchISBN2 = matchISBN2.replace( / +/g, '' );
					citation = new Citation( 'isbn', matchISBN2 );
					cr.response.citations.push( citation );
					cr.getResults.push( this.requestToZotISBN( citation, cr ) );
					this.recordInputType( cr, 'isbn' );
					return Promise.resolve( cr );
				}
			}
		} else {
			const matchPMIDs = idMatchingUtils.extractPMIDs( search );
			if ( matchPMIDs ) {
				logger.log( 'trace/CitoidService', 'PMID or PMCID detected' );
				citation = new Citation( 'pmid', matchPMIDs[ 1 ] );
				cr.response.citations.push( citation );
				cr.getResults.push( this.requestFromPM( citation, cr ) );
				this.recordInputType( cr, 'pmid' );
				// Possibly a PMCID or an OCLC
				if ( matchPMIDs[ 0 ] === matchPMIDs[ 1 ] ) { // Just a string of less than 9 digits
					citation = new Citation( 'pmcid', `PMC${ matchPMIDs[ 1 ] }` );
					cr.response.citations.push( citation );
					cr.getResults.push( this.requestFromPM( citation, cr ) );
					cr.request.inputType = 'multiple';
				}
				return Promise.resolve( cr );
			}
		}

		// If it has at least one period and no spaces, assume it's a url
		// Matches things like 'example.com', excludes things like 'mediawiki' and 'Harry Potter'.
		if ( url && search.includes( '.' ) && !search.includes( ' ' ) ) {
			logger.log( 'trace/CitoidService', 'Trying URI' );
			citation = new Citation( 'url', url );
			cr.response.citations.push( citation );
			cr.getResults.push( this.requestFromURL( citation, cr ) );
			this.recordInputType( cr, 'url' );
			return Promise.resolve( cr );
		}

		// Case: Unknown input
		// Try open search, and also try to extract URI from inside input

		// Try open search for all other queries
		logger.log( 'trace/CitoidService', 'Trying open search query' );
		citation = new Citation( 'any', search );
		cr.response.citations.push( citation );
		cr.getResults.push( this.requestFromSearch( citation, cr ) );
		this.recordInputType( cr, 'any' );

		// Pulls URL from inside a query contain spaces and other text, i.e. formatted
		// citations like 'The Title. www.example.com. Accessed 5/3/18'
		if ( matchURI ) {
			const matchURIParsed = getURLObjectFromString( matchURI );
			if ( matchURIParsed ) {
				url = urlParse.format( matchURIParsed );
			}
			idValue = encodeURI( url );
			logger.log( 'trace/CitoidService', 'Found URI' );
			citation = new Citation( 'url', idValue );
			cr.response.citations.push( citation );
			cr.getResults.push( this.requestFromURL( citation, cr ) );
			cr.request.inputType = 'multiple';
		}

		return Promise.resolve( cr );
	}

	/**
	 * Generic function for citation objects which are unable to be created
	 *
	 * @param {Citation} citation
	 * @param {CitoidRequest} cr
	 * @param {Object} [error] optional CitoidError object
	 * @return {CitoidRequest}
	 */
	rejectWithError( citation, cr, error ) {
		if ( error ) {
			citation.error = error;
		}
		if ( !citation.error ) {
			citation.error = new CitoidError(); // internal server error
		}
		return cr;
	}

	/**
	 * Generic function for failed creation of ISBN requests
	 *
	 * @param {Citation} citation
	 * @param {CitoidRequest} cr
	 * @return {CitoidRequest}
	 */
	rejectISBN( citation, cr ) {
		const message = `Unable to retrieve data from ISBN ${ citation.isbn }`;
		cr.logger.log( 'debug/ISBN', message );
		citation.error = new CitoidError( null, message, 404 );
		return cr;
	}

	/**
	 * Promise of citation metadata from a DOI
	 *
	 * @param {Citation} citation
	 * @param {CitoidRequest} cr CitoidRequest with doi and format
	 * @return {CitoidRequest|Promise<CitoidRequest>} Modified CitoidRequest object,
	 * might be wrapped in a Promise
	 */
	requestFromDOI( citation, cr ) {
		cr.logger.log( 'trace/CitoidService', 'requestFromDOI method' );
		citation.format = cr.format;
		const doi = citation.doi = citation.doi || cr.doi;

		if ( doi === undefined ) {
			return Promise.reject( 'No doi in citoid request object' );
		}

		// We don't wait for this promise to finish because it can be quite slow;
		// If it gets the IDs in time, good, if not, it won't.
		if ( !citation.hasRequestedPubMed && ( doi || citation.pmcid || citation.pmid ) ) {
			citation.hasRequestedPubMed = this.exporter.fetchPubMedIDs( citation, cr.request );
		}

		const onReject = () => {
			const message = `Unable to resolve DOI ${ encodeURI( doi ) }`;
			cr.logger.log( 'debug/DOI', message );
			citation.error = new CitoidError( null, message, 404 );
			return cr;
		};

		//  Zotero
		const onResolve = ( innerCr ) => {
			innerCr.logger.log( 'trace/zotero', 'Successfully retrieved body from Zotero' );
			citation.error = null;
			return innerCr;
		};

		// Get data from crossref - reject promise if not 200
		const crossref = () => this.crossRefService.doi( doi, cr.request ).then( ( metadata ) => {
			if ( metadata.type && cRef.types[ metadata.type ] ) {
				citation.content.itemType = cRef.types[ metadata.type ];
			} else {
				citation.content.itemType = 'journalArticle'; // Default itemType
			}

			const typeTranslator = cRef[ citation.content.itemType ];
			// If there are no appropriate translators, return.
			if ( !typeTranslator ) {
				return onReject();
			}

			citation.content = this.translator.translate( citation.content,
				metadata, typeTranslator );

			citation.source.push( 'Crossref' );

			citation.error = null; // Clear any previously existing citation errors

			return cr;
			// Rejection handler
		}, () => {
			cr.logger.log( 'debug/scraper', 'Failed to get crossRef data' );
			return Promise.reject();
		} ).catch( ( e ) => {
			cr.logger.log( 'debug/citoidRequest', e );
			return Promise.reject();
		} );

		// Resolve canonical URL from DOI URL - reject promise if not 200
		// TODO: remove duplicate unshorten as requestFromUrl does this already
		const fromURL = () => unshorten( `https://doi.org/${ doi }`, cr, citation, doiScrapeTimeout )
			.then( ( cit ) => {
				// Send canonical URL to requestFromURL
				cr.logger.log( 'debug/DOI', `Resolved DOI ${
					doi } to URL ${ cit.resolvedUrl
				}; Sending to requestFromURL` );
				return this.requestFromURL( cit, cr, true ).then(
					() => {
						if ( cit.error ) {
							return Promise.reject();
						} else {
							return cr;
						}
					} );

			}, () => Promise.reject()
			);

		// Native scrape if zotero isn't enabled or fails, with fallback to crossref
		const resolveAndScrape = () => fromURL().then(
			() => cr,
			// Try cross if it fails
			() => crossref().then(
				() => cr,
				// 404 response if crossref fails as well
				() => onReject()
			) );

		// Only query Zotero if it is enabled
		if ( this.conf.zotero ) {
			return this.zoteroService.zoteroSearchRequest( doi, cr, citation )
				.then( onResolve, resolveAndScrape )
				.catch( ( error ) => {
					cr.logger.log( 'warn/zotero', error );
					this.stats.zotero.req.error.increment( 1 );
				} );
			// Resolve doi ourselves if zotero is disabled
		} else {
			return resolveAndScrape();
		}
	}

	/**
	 * Requests citation metadata from a PMID or PMCID identifier.
	 *
	 * @param {Citation} citation
	 * @param {CitoidRequest} cr CitoidRequest with pm(c)id, type and format
	 * @return {CitoidRequest|Promise<CitoidRequest>} Modified CitoidRequest object,
	 * might be wrapped in a Promise
	 */
	requestFromPM( citation, cr ) {
		cr.logger.log( 'trace/CitoidService', 'requestFromPM method' );
		citation.format = cr.format;
		citation.doi = citation.doi || cr.doi;

		// If pubmed != true, we don't wait for this promise to finish because it can be quite slow
		// If it gets the IDs in time, good, if not, it won't.
		if ( !citation.hasRequestedPubMed && ( citation.doi || citation.pmcid || citation.pmid ) ) {
			citation.hasRequestedPubMed = this.exporter.fetchPubMedIDs( citation, cr.request );
		}

		let message;
		const type = citation.idType;
		const pmcBaseURL = 'https://pmc.ncbi.nlm.nih.gov/articles/';
		const pmidBaseUrl = 'https://pubmed.ncbi.nlm.nih.gov/';
		const logger = cr.logger;
		const zotero = this.conf.zotero;

		switch ( type ) {
			case 'pmid':
				// Set url in Citation object for subsequent zoteroWebRequest
				citation.url = `${ pmidBaseUrl }${ citation.pmid }`;
				break;
			case 'pmcid':
				// Set url in Citation object for subsequent zoteroWebRequest
				citation.url = `${ pmcBaseURL }${ citation.pmcid }/`;
				break;
			default:
				message = `Unknown PubMed type: ${ type }`;
				logger.log( 'warn/pubmed', message );
				citation.error = new CitoidError( null, message, 404 );
				return cr;
		}

		logger.log( 'debug/pubmed', {
			from: citation.idValue,
			to: citation.url,
			type
		} );

		// Create error and return citoidResponse with error
		const failure = ( innerCr ) => {
			message = `Unable to locate resource with ${ type } ${ citation.idValue }`;
			citation.error = new CitoidError( null, message, 404 );
			logger.log( 'info/pubmed', message );
			return innerCr;
		};

		// Fallback to pubmed doi translator if Zotero is down or translator not found
		const fallback = ( innerCr ) => this.pubMedService
			.convert( citation.idValue, innerCr.request )
			.then( ( obj ) => {
				const doi = obj.records[ 0 ].doi;
				logger.log( 'debug/pubmed', `Got DOI ${ doi }` );
				if ( doi ) {
					innerCr.doi = doi;
					citation.doi = doi;
					citation.source.push( 'PubMed' );

					return this.requestFromDOI( citation, innerCr ).catch( ( e ) => {
						logger.log( 'debug/pubmed', e.Error );
						return failure( innerCr );
					} );
				} else {
					logger.log( 'debug/pubmed', 'No DOI found' );
					return failure( innerCr );
				}
			}, () => {
				logger.log( 'debug/pubmed', 'Pubmed request failed' );
				return failure( innerCr );
			} );

		const onResolve = ( innerCr ) => {
			logger.log( 'trace/zotero', 'Successfully retrieved body from Zotero' );
			return innerCr;
		};

		const onReject = ( response ) => {
			// Case: Zotero service is unreachable
			if ( response && ( response.status === 502 || response.status === 504 ) ) {
				return fallback( cr );
			}
			// Case: Translator for pubmed is not present or is broken
			// TODO: Test
			if ( response && response.status === 501 ) {
				return fallback( cr );
			} else {
				return failure( cr );
			}
		};

		let id; // pmid or doi; pmc not available from Zotero
		// Only query Zotero if it is enabled
		if ( zotero ) {
			id = citation.doi || citation.pmid;
			// Use more polite search eutils request if pmid or doi is available
			if ( id ) {
				return this.zoteroService.zoteroSearchRequest( id, cr, citation )
					.then( onResolve, onReject )
					.catch( ( error ) => {
						logger.log( 'warn/zotero', error );
						this.stats.zotero.req.error.increment( 1 );
					} );
			} else {
				// Wait for extra ids to finish, even if pubmed !== true in config
				return citation.hasRequestedPubMed.then( ( innerCit ) => {
					id = innerCit.pmid || innerCit.doi;
					return this.zoteroService.zoteroSearchRequest( id, cr, innerCit )
						.then( onResolve, onReject )
						.catch( ( error ) => {
							logger.log( 'warn/zotero', error );
							this.stats.zotero.req.error.increment( 1 );
						} );
				} );
			}
		} else {
			return fallback( cr );
		}

	}

	/**
	 * Handle PDF sources, for now only by returning a webpage response
	 *
	 * @param {Citation} citation
	 * @param {CitoidRequest} cr
	 * @return {CitoidRequest} Modified CitoidRequest object with webpage response
	 */
	requestFromPDF( citation, cr ) {
		citation.content.itemType = 'webpage';
		citation.content.url = citation.resolvedUrl || citation.url;

		// use the URL hostname as title
		citation.content = fixWebsiteTitle( citation.content );
		citation.content.title = getDomain( citation.content.websiteTitle );

		citation.content = fixAccessDate( citation.content );

		citation.source.push( 'pdf-mvp' );
		return cr;
	}

	/**
	 * Promise of requested citation metadata from a URL
	 *
	 * @param {Citation} citation
	 * @param {CitoidRequest} cr CitoidRequest with new functions added to getResults Array
	 * @param {boolean} [reqDOI=false] True if this method is being called from requestFromDOI
	 * @return {CitoidRequest|Promise<CitoidRequest>} Modified CitoidRequest object,
	 * might be wrapped in a Promise
	 */
	requestFromURL( citation, cr, reqDOI ) {
		cr.logger.log( 'trace/CitoidService', 'requestFromURL method' );
		citation.format = cr.format;
		citation.doi = citation.doi || cr.doi;
		reqDOI = reqDOI || false;

		// If pubmed != true, we don't wait for this promise to finish because it can be quite slow
		// If it gets the IDs in time, good, if not, it won't.
		if ( !citation.hasRequestedPubMed && ( citation.doi || citation.pmcid || citation.pmid ) ) {
			citation.hasRequestedPubMed = this.exporter.fetchPubMedIDs( citation, cr.request );
		}

		const zotero = this.conf.zotero;
		const wayback = this.conf.wayback;
		const timeout = reqDOI ? doiScrapeTimeout : undefined;

		const url = citation.resolvedUrl || citation.url;

		if ( !url ) {
			citation.error = new CitoidError( null, 'No URL provided', 500 );
			cr.logger.log( 'warn/CitoidService', 'requestFromURL called with no URL' );
			return cr;
		}

		// Check if archive.org web url to bypass Zotero, which gives worse results
		// eslint-disable-next-line security/detect-unsafe-regex
		const archiveMatch = /^(?:https?:\/\/)?(?:web|wayback)\.archive\.org\/web\/\d{1,14}\//.test( url );

		// Declare these even if they don't end up being needed
		let checkWaybackProm;
		let rejectWayback;

		const storeRequestErrors = ( error ) => {
			if ( error instanceof CitoidError ) {
				citation.error = error;
			} else if ( error instanceof Error ) {
				citation.error = new CitoidError( error );
			} else if ( typeof error === 'string' ) {
				citation.error = new CitoidError( null, error, 404 );
			} else {
				citation.error = new CitoidError( null, null, 404 );
			}
		};

		// Define generic rejection handler
		const reject = ( error ) => {
			storeRequestErrors( error );
			cr.logger.log( 'trace/CitoidService', 'Url request failed' );
			if ( error instanceof Error ) {
				cr.logger.log( 'warn/CitoidService', {
					msg: `requestFromURL failed for ${ url }`,
					outgoingReqResult: { error: error }
				} );
			} else if ( typeof error === 'string' ) {
				cr.logger.log( 'warn/CitoidService', {
					msg: `requestFromURL failed for ${ url }`,
					outgoingReqResult: { uri: url, msg: error, status: 404 }
				} );
			} else if ( !( error instanceof CitoidError ) ) {
				citation.error = new CitoidError( null, null, 404 );
				cr.logger.log( 'warn/CitoidService', {
					msg: `requestFromURL failed for ${ url }`,
					outgoingReqResult: { uri: url, status: citation.error.responseCode }
				} );
			}

			// Try requesting from DOI if we haven't already done that
			// Do this after creating error for url citation
			if ( !reqDOI && citation.doi ) {
				const doiCit = new Citation( 'doi', citation.doi );
				cr.response.citations.push( doiCit );
				doiCit.format = cr.format;
				cr.logger.log( 'trace/CitoidService', 'Attempting requestFromDOI' );
				return this.requestFromDOI( doiCit, cr ).catch( ( e ) => {
					cr.logger.log( 'warn/CitoidService', {
						msg: `requestFromURL failed for ${ url }`,
						outgoingReqResult: { error: error }
					} );
					doiCit.error = new CitoidError( e );
					return cr;
				} );
			}

			return cr;
		};

		// Start request for archived urls if wayback fallback is enabled
		if ( wayback ) {
			let waybackError = false;
			checkWaybackProm = this.waybackService.availability( url, cr.request )
				.catch( ( e ) => {
					// hacky way to deal with unhandled rejections that return before handlers added
					waybackError = true;
				} );

			rejectWayback = ( error ) => {
				cr.logger.log( 'trace/CitoidService', 'Checking wayback for url' );
				return checkWaybackProm.then( ( results ) => {
					if ( waybackError ||
						( error instanceof CitoidError && error.responseCode === 415 ) ) {
						return reject( error );
					}
					citation.setWaybackParams( results );
					cr.logger.log( 'trace/CitoidService', 'Wayback request succeeded, scraping archived version' );
					storeRequestErrors( error );
					return this.scraper.scrape( citation, cr, results.url, timeout );
				},
				() => reject( error ) );
			};
		}

		cr.logger.log( 'trace/CitoidService', 'Looking for redirects' );
		return unshorten( url, cr, citation, timeout )
			.then( ( cit ) => {

				if ( cit.resolvedUrl !== cit.url ) {
					cr.logger.log( 'debug/CitoidService', `Redirect detected to ${ cit.resolvedUrl }` );
				}

				const contentType = getContentTypeFromResponse( cit.response ) || '';
				if ( !reqDOI ) {
					// Keep the type from the user-provided URL when a DOI lookup follows.
					cr.response.sourceContentType = contentType;
				}

				const validTypes = [
					'application/xhtml+xml',
					'text/html',
					'text/plain'
				];

				if ( cr.pdfSupport ) {
					validTypes.push( 'application/pdf' );
				}

				// FIXME: Might make sense to also fail when the contenType could not be determined
				if ( contentType && !validTypes.includes( contentType ) ) {
					cr.logger.log( 'trace/CitoidService', `Invalid Content-type in head: ${ contentType }` );
					const resUrl = cit.resolvedUrl || url;
					// If called from requestFromDOI  we're racing with crossRef so don't error
					if ( reqDOI ) {
						cr.logger.log( 'warn/CitoidService', {
							msg: `requestFromURL failed for ${ resUrl }`,
							outgoingReqResult: { status: cit.response.status, uri: resUrl }
						} );
						return Promise.reject( 'Invalid content type' );
					}
					cr.logger.log( 'warn/CitoidService', {
						msg: `requestFromURL failed for ${ resUrl }`,
						outgoingReqResult: { status: cit.response.status, uri: resUrl }
					} );
					return reject( new CitoidError( null, null, 415, contentType ) );
				}

				// Try extracting PDF content
				if ( cr.pdfSupport && contentType === 'application/pdf' ) {
					// when called from requestFromDOI, so already falls back on DOI
					// TODO handle case where DOI resolves to PDF and add fallback requestFromDOI
					if ( reqDOI ) {
						return Promise.reject( 'PDF source' );
					}
					if ( !citation.doi ) {
						return this.requestFromPDF( citation, cr );
					}
					// Use the PDF stub only if the DOI request fails
					const pdfUrl = citation.url;
					const pdfResolvedUrl = citation.resolvedUrl;
					citation.error = new CitoidError( null, null, 415, contentType );
					return this.requestFromDOI( citation, cr ).then( ( innerCr ) => {
						if ( citation.error ) {
							citation.error = null;
							citation.url = pdfUrl;
							citation.resolvedUrl = pdfResolvedUrl;
							return this.requestFromPDF( citation, cr );
						}
						return innerCr;
					} );
				}

				// Uses Zotero
				const zotReq = () => {
					const logger = cr.logger;
					logger.log( 'trace/zotero', 'Looking for redirects' );
					return this.zoteroService.zoteroWebRequest( cr, citation )
						.then(
							// Success
							( innerCr ) => {
								logger.log( 'trace/zotero', 'Successfully retrieved body from Zotero' );
								cr.logger.log( 'info/CitoidService', {
									msg: `requestFromURL succeeded for url ${ citation.url }`,
									outgoingReqResult: { uri: citation.url, status: 200 }
								} );
								return innerCr;
							},
							// Failure
							() => {
								logger.log( 'warn/zotero', `No Zot response available for ${ cit.resolvedUrl || citation.url }` );
								citation.url = cit.resolvedUrl || url;
								if ( cr.error && cr.error.responseCode === 415 ) {
									const failedUrl = cit.resolvedUrl || citation.url;
									cr.logger.log( 'warn/CitoidService', {
										msg: `requestFromURL failed for ${ failedUrl }`,
										outgoingReqResult: {
											status: cit.response && cit.response.status,
											uri: failedUrl
										}
									} );
									return reject( cr.error );
								} else {
									return this.scraper.scrape( citation, cr, undefined, timeout );
								}
							} )
						.catch( ( error ) => {
							logger.log( 'warn/zotero', error );
							this.stats.zotero.req.error.increment( 1 );
						} );
				};

				// Don't query Zotero if disabled or if we need to bypass it
				if ( zotero && !archiveMatch ) {
					return zotReq();
				} else {
					return this.scraper.scrape( citation, cr, undefined, timeout )
						.then( ( innerCr ) => {
							if ( citation.error ) {
								return reject( citation.error.error || citation.error.msg );
							} else {
								return innerCr;
							}
						} )
						.catch( ( error ) => reject( error ) );
				}

			}
			// Failure handler for unshorten
			).catch( ( error ) => {
				if ( wayback ) {
					return rejectWayback( error );
				} else {
					return reject( error );
				}
			} );
	}

	/**
	 * Promise of requested citation metadata from an open search query,
	 * i.e. a plain text formatted citation or the title of a work.
	 * Currently only uses crossRef and returns ~2 results.
	 *
	 * @param {Citation} citation
	 * @param {CitoidRequest} cr CitoidRequest
	 * @return {CitoidRequest|Promise<CitoidRequest>} Modified CitoidRequest object,
	 * might be wrapped in a Promise
	 */
	requestFromSearch( citation, cr ) {
		cr.logger.log( 'trace/CitoidService', 'requestFromSearch method' );
		citation.format = cr.format;

		return this.crossRefService.search( citation.any, cr.request )
			.then( ( metadataArray ) => {
				// Handle array of metadata results
				if ( !Array.isArray( metadataArray ) ) {
					metadataArray = [ metadataArray ];
				}

				// Process each metadata result
				metadataArray.forEach( ( metadata, index ) => {
					let cit;
					if ( index === 0 ) {
						// Use the existing citation object for the first result
						cit = citation;
					} else {
						// Create new citation objects for additional results
						cit = new Citation( 'any', citation.any );
						cit.format = cr.format;
						cr.response.citations.push( cit );
					}

					// Set citation type from crossref type
					// This will *not* overwrite previously set itemType i.e. from citationFromCR
					if ( metadata.type && cRef.types[ metadata.type ] ) {
						cit.content.itemType = cRef.types[ metadata.type ];
					} else {
						cit.content.itemType = 'journalArticle'; // Default itemType
					}

					const typeTranslator = cRef[ cit.content.itemType ];
					// If there are no appropriate translators, return.
					// This should not be reachable.
					if ( !typeTranslator ) {
						cr.logger.log( 'warn/scraper', 'No type translator' );
						cit.error = new CitoidError( null, 'No type translator available', 500 );
						return;
					}

					cit.content = this.translator.translate( cit.content,
						metadata, typeTranslator );

					cit.content.accessDate = ( new Date() ).toISOString().slice( 0, 10 );

					cit.source.push( 'Crossref' );
				} );

				return cr;
			} ).catch( ( e ) => {
				cr.logger.log( 'debug/citoidRequest', e );
				const message = `No results for search term ${ citation.any }`;
				citation.error = new CitoidError( null, message, 404 );
				return cr;
			} );
	}

	/**
	 * Promise of requested citation metadata from an ISBN. Uses zotero search endpoint.
	 *
	 * @param {Citation} citation
	 * @param {CitoidRequest} cr CitoidRequest with pm(c)id, type and format
	 * @return {CitoidRequest|Promise<CitoidRequest>} Modified CitoidRequest object,
	 * might be wrapped in a Promise
	 */
	requestToZotISBN( citation, cr ) {
		cr.logger.log( 'trace/CitoidService', 'requestToZotISBN method' );
		citation.format = cr.format;
		citation.doi = cr.doi;

		// Make request to zotero search endpoint
		return this.zoteroService.zoteroSearchRequest( citation.isbn, cr, citation ).then(
			( body ) => {
				cr.logger.log( 'trace/zotero', 'Successfully retrieved body from Zotero' );
				// add library catalog to source
				if ( citation.content.libraryCatalog ) {
					citation.source.push( citation.content.libraryCatalog );
				}
				return cr;
			},
			// Rejection handler
			() => {
				cr.logger.log( 'warn/zotero', `Unable to retrieve metadata from ISBN ${ citation.isbn } from Zotero` );
				return this.rejectISBN( citation, cr );
			} );

	}
}

module.exports = CitoidService;
