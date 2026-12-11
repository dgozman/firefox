/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

"use strict";

const {Helper} = ChromeUtils.importESModule('chrome://juggler/content/Helper.js');
const {NetUtil} = ChromeUtils.importESModule('resource://gre/modules/NetUtil.sys.mjs');
const { ChannelEventSinkFactory } = ChromeUtils.importESModule("chrome://juggler/content/ChannelEventSink.sys.mjs");


const Cc = Components.classes;
const Ci = Components.interfaces;
const Cu = Components.utils;
const Cr = Components.results;
const Cm = Components.manager;
const CC = Components.Constructor;
const helper = new Helper();

const UINT32_MAX = Math.pow(2, 32)-1;

const BinaryInputStream = CC('@mozilla.org/binaryinputstream;1', 'nsIBinaryInputStream', 'setInputStream');
const BinaryOutputStream = CC('@mozilla.org/binaryoutputstream;1', 'nsIBinaryOutputStream', 'setOutputStream');
const StorageStream = CC('@mozilla.org/storagestream;1', 'nsIStorageStream', 'init');

// Cap response storage with 100Mb per tracked tab.
const MAX_RESPONSE_STORAGE_SIZE = 100 * 1024 * 1024;

// Carries the request id over a transparent redirect, see NetworkRequestInterceptor.resume().
const TRANSPARENT_REDIRECT_PROPERTY = 'juggler.transparentRedirectRequestId';

const pageNetworkSymbol = Symbol('PageNetwork');

export class PageNetwork {
  static forPageTarget(target) {
    if (!target)
      return undefined;
    let result = target[pageNetworkSymbol];
    if (!result) {
      result = new PageNetwork(target);
      target[pageNetworkSymbol] = result;
    }
    return result;
  }

  constructor(target) {
    helper.decorateAsEventEmitter(this);
    this._target = target;
    this._extraHTTPHeaders = null;
    this._responseStorage = new ResponseStorage(MAX_RESPONSE_STORAGE_SIZE, MAX_RESPONSE_STORAGE_SIZE / 10);
    this._requestInterceptionEnabled = false;
    this._legacyRequestInterception = false;
    this._bypassServiceWorker = false;
    // This is requestId => interceptor map, only contains requests that are
    // awaiting interception action (abort, resume, fulfill) over the protocol.
    this._interceptedRequests = new Map();
  }

  setExtraHTTPHeaders(headers) {
    this._extraHTTPHeaders = headers;
  }

  combinedExtraHTTPHeaders() {
    return [
      ...(this._target.browserContext().extraHTTPHeaders || []),
      ...(this._extraHTTPHeaders || []),
    ];
  }

  enableRequestInterception(bypassServiceWorker, legacy) {
    this._requestInterceptionEnabled = true;
    this._legacyRequestInterception = !!legacy;
    this._bypassServiceWorker = !!bypassServiceWorker;
  }

  disableRequestInterception() {
    this._requestInterceptionEnabled = false;
    this._legacyRequestInterception = false;
    this._bypassServiceWorker = false;
    for (const intercepted of this._interceptedRequests.values())
      intercepted.resume();
    this._interceptedRequests.clear();
  }

  resumeInterceptedRequest(requestId, url, method, headers, postData) {
    this._answerIntercepted(requestId, intercepted => intercepted.resume(url, method, headers, postData));
  }

  fulfillInterceptedRequest(requestId, status, statusText, headers, base64body) {
    this._answerIntercepted(requestId, intercepted => intercepted.fulfill(status, statusText, headers, base64body));
  }

  abortInterceptedRequest(requestId, errorCode) {
    this._answerIntercepted(requestId, intercepted => intercepted.abort(errorCode));
  }

  getResponseBody(requestId) {
    if (!this._responseStorage)
      throw new Error('Responses are not tracked for the given browser');
    return this._responseStorage.getBase64EncodedResponse(requestId);
  }

  _answerIntercepted(requestId, action) {
    const intercepted = this._interceptedRequests.get(requestId);
    if (!intercepted)
      throw new Error(`Cannot find request "${requestId}"`);
    this._interceptedRequests.delete(requestId);
    try {
      action(intercepted);
    } catch (e) {
      // When the action throws, say for a malformed url, the request is still intercepted
      // and has to stay answerable.
      this._interceptedRequests.set(requestId, intercepted);
      throw e;
    }
  }
}

class NetworkRequest {
  constructor(networkObserver, httpChannel, redirectedFrom) {
    this._networkObserver = networkObserver;
    this.httpChannel = httpChannel;
    this._requestHeaders = undefined;

    const loadInfo = this.httpChannel.loadInfo;
    const browsingContext = loadInfo?.frameBrowsingContext
      || loadInfo?.associatedBrowsingContext
      || loadInfo?.workerAssociatedBrowsingContext
      || loadInfo?.browsingContext;

    this._frameId = helper.browsingContextToFrameId(browsingContext);

    this.requestId = httpChannel.channelId + '';
    // Background cache revalidation inherits the document channel's load info and flags,
    // but does not load a new document.
    const isNavigation = httpChannel.isMainDocumentChannel && !(httpChannel.loadFlags & Ci.nsIRequest.LOAD_BACKGROUND);
    this.navigationId = isNavigation && loadInfo ? helper.toProtocolNavigationId(loadInfo.jugglerLoadIdentifier) : undefined;

    this._redirectedIndex = 0;
    if (redirectedFrom) {
      this.redirectedFromId = redirectedFrom.requestId;
      this._redirectedIndex = redirectedFrom._redirectedIndex + 1;
      this.requestId = this.requestId + '-redirect' + this._redirectedIndex;
      this.navigationId = redirectedFrom.navigationId;
      // Finish previous request now. Since we inherit the listener, we could in theory
      // use onStopRequest, but that will only happen after the last redirect has finished.
      redirectedFrom._sendOnRequestFinished();
    }
    // In case of proxy auth, we get two requests with the same channel:
    // - one is pre-auth
    // - second is with auth header.
    //
    // In this case, we create this NetworkRequest object with a `redirectedFrom`
    // object, and they both share the same httpChannel.
    //
    // Since we want to maintain _channelToRequest map without clashes,
    // we must call `_sendOnRequestFinished` **before** we update it with a new object
    // here.
    if (this._networkObserver._channelToRequest.has(this.httpChannel))
      throw new Error(`Internal Error: invariant is broken for _channelToRequest map`);
    this._networkObserver._channelToRequest.set(this.httpChannel, this);

    if (redirectedFrom) {
      this._pageNetwork = redirectedFrom._pageNetwork;
    } else if (browsingContext) {
      const target = this._networkObserver._targetRegistry.targetForBrowserId(browsingContext.browserId);
      this._pageNetwork = PageNetwork.forPageTarget(target);
    }
    this._overriddenHeadersForRedirect = redirectedFrom?._overriddenHeadersForRedirect;
    this._sentOnRequest = false;
    this._sentOnResponse = false;
    this._fulfilled = false;

    if (this._overriddenHeadersForRedirect)
      overrideRequestHeaders(httpChannel, this._overriddenHeadersForRedirect);
    else if (this._pageNetwork)
      appendExtraHTTPHeaders(httpChannel, this._pageNetwork.combinedExtraHTTPHeaders());

    this._responseBodyChunks = [];

    httpChannel.QueryInterface(Ci.nsITraceableChannel);
    this._originalListener = httpChannel.setNewListener(this);
    if (redirectedFrom) {
      // Listener is inherited for regular redirects, so we'd like to avoid
      // calling into previous NetworkRequest.
      this._originalListener = redirectedFrom._originalListener;
    }

    this._previousCallbacks = httpChannel.notificationCallbacks;
    httpChannel.notificationCallbacks = this;

    this.QueryInterface = ChromeUtils.generateQI([
      Ci.nsIAuthPrompt2,
      Ci.nsIAuthPromptProvider,
      Ci.nsIInterfaceRequestor,
      Ci.nsIStreamListener,
    ]);

    // There are two ways to intercept a request. The one to use is chosen here,
    // once per request, from what setRequestInterception asked for.
    this._interceptor = this._usesLegacyInterception() ? new LegacyNetworkRequestInterceptor(this) : new NetworkRequestInterceptor(this);

    if (this.redirectedFromId) {
      // Redirects are not interceptable.
      this._sendOnRequest(false);
      // Everything we need from the previous request has been inherited above.
      redirectedFrom._releaseReferences();
    }
  }

  // Instrumentation called by NetworkObserver, from "http-on-before-connect":
  // the request is final, and neither the cache nor the network were asked yet.
  // A service worker has already had its turn by now.
  _onBeforeConnect() {
    this._interceptor.onBeforeConnect();
  }

  // Instrumentation called by NetworkObserver.
  _onInternalRedirect(newChannel) {
    // Intercepted requests produce "internal redirects" - this is both for our own
    // interception and service workers.
    // An internal redirect does not necessarily have the same channelId,
    // but inherits notificationCallbacks and the listener,
    // and should be used instead of an old channel.
    // Preserve effective headers before interception replaces the channel.
    this._requestHeaders ||= requestHeaders(this.httpChannel);
    this._networkObserver._channelToRequest.delete(this.httpChannel);
    this.httpChannel = newChannel;
    this._networkObserver._channelToRequest.set(this.httpChannel, this);
  }

  // Instrumentation called by NetworkObserver.
  _onInternalRedirectReady() {
    this._interceptor.onInternalRedirectReady();
  }

  // nsIInterfaceRequestor
  getInterface(iid) {
    if (iid.equals(Ci.nsIAuthPrompt2) || iid.equals(Ci.nsIAuthPromptProvider))
      return this;
    if (iid.equals(Ci.nsIAuthPrompt))  // Block nsIAuthPrompt - we want nsIAuthPrompt2 to be used instead.
      throw Cr.NS_ERROR_NO_INTERFACE;
    // The legacy interceptor takes the place of the service worker's controller.
    if (iid.equals(Ci.nsINetworkInterceptController) && this._interceptor.interceptController())
      return this._interceptor.interceptController();
    if (this._previousCallbacks)
      return this._previousCallbacks.getInterface(iid);
    throw Cr.NS_ERROR_NO_INTERFACE;
  }

  // nsIAuthPromptProvider
  getAuthPrompt(aPromptReason, iid) {
    return this;
  }

  // nsIAuthPrompt2
  asyncPromptAuth(aChannel, aCallback, aContext, level, authInfo) {
    let canceled = false;
    Promise.resolve().then(() => {
      if (canceled)
        return;
      const hasAuth = this.promptAuth(aChannel, level, authInfo);
      if (hasAuth)
        aCallback.onAuthAvailable(aContext, authInfo);
      else
        aCallback.onAuthCancelled(aContext, true);
    });
    return {
      QueryInterface: ChromeUtils.generateQI([Ci.nsICancelable]),
      cancel: () => {
        aCallback.onAuthCancelled(aContext, false);
        canceled = true;
      }
    };
  }

  // nsIAuthPrompt2
  promptAuth(aChannel, level, authInfo) {
    if (authInfo.flags & Ci.nsIAuthInformation.PREVIOUS_FAILED)
      return false;
    const pageNetwork = this._pageNetwork;
    if (!pageNetwork)
      return false;
    let credentials = null;
    if (authInfo.flags & Ci.nsIAuthInformation.AUTH_PROXY) {
      const proxy = this._networkObserver._targetRegistry.getProxyInfo(aChannel);
      credentials = proxy ? {username: proxy.username, password: proxy.password} : null;
    } else {
      const origin = (aChannel.URI.scheme + '://' + aChannel.URI.hostPort).toLowerCase();
      const httpCredentials = pageNetwork._target.browserContext().httpCredentials || [];
      credentials = httpCredentials.find(c => !c.origin || c.origin.toLowerCase() === origin) || null;
    }
    if (!credentials)
      return false;
    authInfo.username = credentials.username;
    authInfo.password = credentials.password;
    // This will produce a new request with respective auth header set.
    // It will have the same id as ours. We expect it to arrive as new request and
    // will treat it as our own redirect.
    this._networkObserver._expectRedirect(this.httpChannel.channelId + '', this);
    return true;
  }

  // nsIStreamListener
  onDataAvailable(aRequest, aInputStream, aOffset, aCount) {
    // Turns out webcompat shims might redirect to
    // SimpleChannel, so we get requests from a different channel.
    // See https://github.com/microsoft/playwright/issues/9418#issuecomment-944836244
    if (aRequest !== this.httpChannel)
      return;
    // For requests with internal redirect (e.g. intercepted by Service Worker),
    // we do not get onResponse normally, but we do get nsIStreamListener notifications.
    this._sendOnResponse(false);

    const iStream = new BinaryInputStream(aInputStream);
    const sStream = new StorageStream(8192, aCount, null);
    const oStream = new BinaryOutputStream(sStream.getOutputStream(0));

    // Copy received data as they come.
    const data = iStream.readBytes(aCount);
    this._responseBodyChunks.push(data);

    oStream.writeBytes(data, aCount);
    try {
      this._originalListener.onDataAvailable(aRequest, sStream.newInputStream(0), aOffset, aCount);
    } catch (e) {
      // Be ready to original listener exceptions.
    }
  }

  // nsIStreamListener
  onStartRequest(aRequest) {
    // Turns out webcompat shims might redirect to
    // SimpleChannel, so we get requests from a different channel.
    // See https://github.com/microsoft/playwright/issues/9418#issuecomment-944836244
    if (aRequest !== this.httpChannel)
      return;
    this._sendOnRequest(false);
    try {
      this._originalListener.onStartRequest(aRequest);
    } catch (e) {
      // Be ready to original listener exceptions.
    }
    // Scripts cached as bytecode are delivered as such, rather than as the original
    // response. Read the original content from the cache instead, like DevTools do.
    if (this._pageNetwork && hasAlternativeData(aRequest))
      this._originalBodyPromise = readOriginalCacheContent(aRequest);
  }

  // nsIStreamListener
  onStopRequest(aRequest, aStatusCode) {
    // Turns out webcompat shims might redirect to
    // SimpleChannel, so we get requests from a different channel.
    // See https://github.com/microsoft/playwright/issues/9418#issuecomment-944836244
    if (aRequest !== this.httpChannel) {
      // The non-HTTP redirect has finished, but its original channel is still tracked.
      this._networkObserver._channelToRequest.delete(this.httpChannel);
      this._releaseReferences();
      return;
    }
    try {
      this._originalListener.onStopRequest(aRequest, aStatusCode);
    } catch (e) {
      // Be ready to original listener exceptions.
    }

    if (aStatusCode === 0) {
      // For requests with internal redirect (e.g. intercepted by Service Worker),
      // we do not get onResponse normally, but we do get nsIRequestObserver notifications.
      this._sendOnResponse(false);
      // Capture the sizes now, they change to those of the bytecode later on.
      const finishedEvent = this._requestFinishedEvent();
      const finish = body => {
        this._pageNetwork?._responseStorage.addResponseBody(this, body);
        this._sendOnRequestFinished(finishedEvent);
        this._releaseReferences();
      };
      const originalBodyPromise = this._originalBodyPromise;
      const chunks = this._responseBodyChunks;
      delete this._originalBodyPromise;
      delete this._responseBodyChunks;
      if (originalBodyPromise)
        originalBodyPromise.then(finish);
      else
        finish(chunks.join(''));
      return;
    }
    this._sendOnRequestFailed(aStatusCode);
    delete this._originalBodyPromise;
    delete this._responseBodyChunks;
    this._releaseReferences();
  }

  // Firefox may keep this object alive long after the request has finished
  // through callbacks or delegates, and we don't want to retain the page/window/context.
  _releaseReferences() {
    this.httpChannel = undefined;
    this._originalListener = undefined;
    this._pageNetwork = undefined;
  }

  _shouldIntercept() {
    // We do not want to intercept any redirects, because we are not able
    // to intercept subresource redirects, and it's unreliable for main requests.
    if (this.redirectedFromId)
      return false;
    const pageNetwork = this._pageNetwork;
    if (!pageNetwork)
      return false;
    if (pageNetwork._requestInterceptionEnabled)
      return true;
    const browserContext = pageNetwork._target.browserContext();
    if (browserContext.requestInterceptionEnabled)
      return true;
    return false;
  }

  _usesLegacyInterception() {
    const pageNetwork = this._pageNetwork;
    if (!pageNetwork)
      return false;
    // The page's own setting wins over the one of its browser context.
    if (pageNetwork._requestInterceptionEnabled)
      return pageNetwork._legacyRequestInterception;
    const browserContext = pageNetwork._target.browserContext();
    return !!browserContext.requestInterceptionEnabled && !!browserContext.legacyRequestInterception;
  }

  _shouldBypassServiceWorker() {
    return !!this._pageNetwork?._bypassServiceWorker && this._shouldIntercept();
  }

  _sendOnRequest(isIntercepted) {
    if (this._sentOnRequest) {
      // We can come here twice because:
      // - Redirects call _sendOnRequest in the constructor and from "http-on-before-connect".
      // - All other requests might call _sendOnRequest from onStartRequest and from "http-on-before-connect".
      // - All requests call _sendOnRequest from _sendOnResponse to avoid responses without requests.
      return;
    }
    this._sentOnRequest = true;

    const pageNetwork = this._pageNetwork;
    if (!pageNetwork)
      return;
    const loadInfo = this.httpChannel.loadInfo;
    const causeType = loadInfo?.externalContentPolicyType || Ci.nsIContentPolicy.TYPE_OTHER;
    const internalCauseType = loadInfo?.internalContentPolicyType || Ci.nsIContentPolicy.TYPE_OTHER;
    pageNetwork.emit(PageNetwork.Events.Request, {
      url: this.httpChannel.URI.spec,
      frameId: this._frameId,
      isIntercepted,
      requestId: this.requestId,
      redirectedFrom: this.redirectedFromId,
      postData: readRequestPostData(this.httpChannel),
      headers: this._requestHeaders || requestHeaders(this.httpChannel),
      method: this.httpChannel.requestMethod,
      navigationId: this.navigationId,
      cause: causeTypeToString(causeType),
      internalCause: causeTypeToString(internalCauseType),
    }, this._frameId);
  }

  _sendOnResponse(fromCache, opt_statusCode, opt_statusText) {
    // For internal redirects, and perhaps something else that we lack test coverage for,
    // we can arrive here before onStartRequest has fired. Make sure we
    // notify about the request first.
    this._sendOnRequest(false);

    if (this._sentOnResponse) {
      // We can come here twice because of an internal redirect, for example:
      // - request was intercepted by a service worker;
      // - HSTS redirect;
      // - CORS preflight;
      // - who knows what else?
      return;
    }
    this._sentOnResponse = true;

    const pageNetwork = this._pageNetwork;
    if (!pageNetwork)
      return;

    this.httpChannel.QueryInterface(Ci.nsIHttpChannelInternal);
    this.httpChannel.QueryInterface(Ci.nsITimedChannel);
    const timing = {
      startTime: this.httpChannel.channelCreationTime,
      domainLookupStart: this.httpChannel.domainLookupStartTime,
      domainLookupEnd: this.httpChannel.domainLookupEndTime,
      connectStart: this.httpChannel.connectStartTime,
      secureConnectionStart: this.httpChannel.secureConnectionStartTime,
      connectEnd: this.httpChannel.connectEndTime,
      requestStart: this.httpChannel.requestStartTime,
      responseStart: this.httpChannel.responseStartTime,
    };

    const { status, statusText, headers } = responseHead(this.httpChannel, fromCache, opt_statusCode, opt_statusText);
    if (redirectStatus.includes(status) && this._overriddenHeadersForRedirect)
      this._overriddenHeadersForRedirect = filterHeadersForRedirect(this._overriddenHeadersForRedirect, this.httpChannel.requestMethod, status);
    let remoteIPAddress = undefined;
    let remotePort = undefined;
    try {
      remoteIPAddress = this.httpChannel.remoteAddress;
      remotePort = this.httpChannel.remotePort;
      // Gecko reports bare IPv6 addresses, bracket them to match Chromium.
      if (remoteIPAddress && remoteIPAddress.includes(':'))
        remoteIPAddress = `[${remoteIPAddress}]`;
    } catch (e) {
      // remoteAddress is not defined for cached requests.
    }

    const fromServiceWorker = this._networkObserver._channelIdsFulfilledByServiceWorker.has(this.requestId);
    this._networkObserver._channelIdsFulfilledByServiceWorker.delete(this.requestId);

    pageNetwork.emit(PageNetwork.Events.Response, {
      requestId: this.requestId,
      securityDetails: getSecurityDetails(this.httpChannel),
      fromCache,
      headers,
      remoteIPAddress,
      remotePort,
      status,
      statusText,
      timing,
      fromServiceWorker,
    }, this._frameId);
  }

  _sendOnRequestFailed(error) {
    const pageNetwork = this._pageNetwork;
    if (pageNetwork) {
      pageNetwork.emit(PageNetwork.Events.RequestFailed, {
        requestId: this.requestId,
        errorCode: helper.getNetworkErrorStatusText(error),
      }, this._frameId);
      // The page has canceled the request before any interception action.
      pageNetwork._interceptedRequests.delete(this.requestId);
    }
    this._networkObserver._transparentRedirects.delete(this.requestId);
    this._networkObserver._channelToRequest.delete(this.httpChannel);
  }

  _sendOnRequestFinished(finishedEvent = this._requestFinishedEvent()) {
    const pageNetwork = this._pageNetwork;
    if (pageNetwork && finishedEvent)
      pageNetwork.emit(PageNetwork.Events.RequestFinished, finishedEvent, this._frameId);
    this._networkObserver._channelToRequest.delete(this.httpChannel);
  }

  _requestFinishedEvent() {
    // Undefined |responseEndTime| means there has been no response yet.
    // This happens when request interception API is used to redirect
    // the request to a different URL.
    // In this case, we should not emit "requestFinished" event.
    if (this.httpChannel.responseEndTime !== undefined) {
      let protocolVersion = undefined;
      try {
        protocolVersion = this.httpChannel.protocolVersion;
      } catch (e) {
        // protocolVersion is unavailable in certain cases.
      };
      return {
        requestId: this.requestId,
        responseEndTime: this.httpChannel.responseEndTime,
        transferSize: this.httpChannel.transferSize,
        encodedBodySize: this.httpChannel.encodedBodySize,
        protocolVersion,
      };
    }
    return null;
  }
}

// Intercepts a request by suspending its channel in "http-on-before-connect", and
// answers with the channel's own API: the same one that WebDriver BiDi and DevTools use.
class NetworkRequestInterceptor {
  constructor(request) {
    this._request = request;
    // Whether the channel is suspended, awaiting an interception action.
    this._suspended = false;
    // Each request is offered for interception once, also when it changes channels on the way.
    this._decided = false;
    this._expectingResumedRequest = undefined;  // { method, headers, postData, carriedHeaders }

    const httpChannel = request.httpChannel;
    // Requests that Firefox keeps away from service workers are its own: CORS preflights,
    // WebSocket handshakes, background cache revalidation. We do not intercept these.
    this._interceptable = !(httpChannel.loadFlags & Ci.nsIChannel.LOAD_BYPASS_SERVICE_WORKER);
    // We are in "http-on-modify-request", the service worker is consulted right after it.
    if (this._interceptable && request._shouldBypassServiceWorker())
      httpChannel.loadFlags |= Ci.nsIChannel.LOAD_BYPASS_SERVICE_WORKER;
  }

  // Public interception API.
  resume(url, method, headers, postData) {
    if (!this._suspended)
      return;
    const httpChannel = this._request.httpChannel;
    if (url) {
      // The request moves to a new channel. Overrides are applied to it when it shows up
      // in "http-on-modify-request", see onInternalRedirectReady(). The new channel
      // starts with default headers, so carry the current ones over.
      const uri = Services.io.newURI(url);
      this._expectingResumedRequest = { method, headers, postData, carriedHeaders: requestHeaders(httpChannel) };
      if (httpChannel.isDocument) {
        // A navigation is redirected for real: the document gets the new url, and the
        // service worker client of the document is carried over. NetworkObserver sees
        // this redirect and keeps the request, see isRedirectingToNewUrl().
        httpChannel.redirectTo(uri);
      } else {
        // For a subresource the page must not see a redirect. A transparent redirect
        // is hidden from the page and from redirect observers, including ourselves.
        this._request._networkObserver._expectTransparentRedirect(this._request);
        // A service worker has seen this request already.
        httpChannel.loadFlags |= Ci.nsIChannel.LOAD_BYPASS_SERVICE_WORKER;
        httpChannel.QueryInterface(Ci.nsIHttpChannelInternal).transparentRedirectTo(uri);
      }
    } else {
      this._applyOverrides(method, headers, postData);
      refreshCookieHeader(httpChannel);
    }
    this._resumeChannel();
  }

  // Public interception API.
  abort(errorCode) {
    if (!this._suspended)
      return;
    this._request.httpChannel.cancel(errorMap[errorCode] || Cr.NS_ERROR_FAILURE);
    // A canceled channel reports the failure to its listener only after it is resumed.
    this._resumeChannel();
  }

  // Public interception API.
  fulfill(status, statusText, headers, base64body) {
    if (!this._suspended)
      return;
    const httpChannel = this._request.httpChannel;
    this._request._fulfilled = true;
    const response = Cc['@mozilla.org/network/replaced-http-response;1'].createInstance(Ci.nsIReplacedHttpResponse);
    response.init();
    response.responseStatus = status;
    response.responseStatusText = statusText;
    for (const header of headers) {
      // Multiple cookies come as a single header with values separated by a new line.
      const values = header.name.toLowerCase() === 'set-cookie' ? header.value.split('\n') : [header.value];
      for (const value of values)
        response.setResponseHeader(header.name, value, true /* merge */);
    }
    response.responseBody = base64body ? atob(base64body) : '';
    httpChannel.QueryInterface(Ci.nsIHttpChannelInternal).setResponseOverride(response);
    // The body is given as is, whatever the Content-Encoding header says.
    if (httpChannel instanceof Ci.nsIEncodedChannel)
      httpChannel.applyConversion = false;
    this._resumeChannel();
  }

  // Called by NetworkRequest: the controller to put in place of the service worker's one.
  interceptController() {
    return undefined;
  }

  // Called by NetworkObserver: whether a redirect of this request is the one that
  // resume() has started to move a navigation to a new url. It is not reported.
  isRedirectingToNewUrl() {
    return !!this._expectingResumedRequest;
  }

  // Called by NetworkRequest, see _onBeforeConnect() there.
  onBeforeConnect() {
    // Firefox's own requests are reported later, once they have all their headers:
    // the WebSocket handshake gets "Upgrade" after this point.
    if (!this._interceptable)
      return;
    // We are told when a suspended channel is canceled, see onCanceledWhileSuspended(),
    // but not about a channel that was canceled before. Leave such a channel alone.
    if (this._decided || !this._shouldIntercept() || this._request.httpChannel.canceled) {
      this._request._sendOnRequest(false);
      return;
    }
    this._decided = true;
    this._request.httpChannel.suspend();
    this._suspended = true;
    this._request._pageNetwork._interceptedRequests.set(this._request.requestId, this);
    this._request._sendOnRequest(true);
  }

  // Called by NetworkRequest.
  onInternalRedirectReady() {
    // A request resumed with a new url is first redirected to a new channel,
    // and then the new channel is ready to be updated.
    if (!this._expectingResumedRequest)
      return;
    const { method, headers, postData, carriedHeaders } = this._expectingResumedRequest;
    this._expectingResumedRequest = undefined;
    if (!headers)
      overrideRequestHeaders(this._request.httpChannel, carriedHeaders);
    this._applyOverrides(method, headers, postData);
  }

  // Called by NetworkObserver. The page has given up on the request, say with
  // AbortController or by navigating away, while it waits for an interception action.
  onCanceledWhileSuspended() {
    // A canceled channel reports the failure to its listener only after it is resumed.
    if (this._suspended)
      this._resumeChannel();
  }

  _shouldIntercept() {
    return this._request._shouldIntercept() && !this._request._usesLegacyInterception();
  }

  _resumeChannel() {
    this._suspended = false;
    this._request.httpChannel.resume();
  }

  _applyOverrides(method, headers, postData) {
    const httpChannel = this._request.httpChannel;
    this._request._overriddenHeadersForRedirect = headers;
    if (headers)
      overrideRequestHeaders(httpChannel, headers);
    if (!method && postData === undefined)
      return;
    // Method and body are locked once request observers were called. Unlock them
    // for a moment, like WebDriver BiDi does.
    const observersCalled = httpChannel.requestObserversCalled;
    httpChannel.requestObserversCalled = false;
    try {
      if (method)
        httpChannel.requestMethod = method;
      if (postData !== undefined)
        setPostData(httpChannel, postData, headers);
    } finally {
      httpChannel.requestObserversCalled = observersCalled;
    }
  }
}

// Intercepts a request the way it was done before NetworkRequestInterceptor, for the
// "legacy" option of setRequestInterception. Takes the place of the controller that
// Firefox asks whether a service worker wants the request, and answers through the
// nsIInterceptedChannel that a service worker would get. Each answer moves the request
// to a new channel. Depends on what Playwright adds to nsIInterceptedChannel.
class LegacyNetworkRequestInterceptor {
  constructor(request) {
    this._request = request;
    this._interceptedChannel = undefined;
    this._shouldYieldInterceptionToServiceWorker = false;
    this._expectingResumedRequest = undefined;  // { method, headers, postData }
    this.QueryInterface = ChromeUtils.generateQI([Ci.nsINetworkInterceptController]);
  }

  // Public interception API.
  resume(url, method, headers, postData) {
    this._expectingResumedRequest = { method, headers, postData };
    const newUri = url ? Services.io.newURI(url) : null;
    this._interceptedChannel.resetInterceptionWithURI(newUri);
    this._interceptedChannel = undefined;
  }

  // Public interception API.
  abort(errorCode) {
    const error = errorMap[errorCode] || Cr.NS_ERROR_FAILURE;
    this._interceptedChannel.cancelInterception(error);
    this._interceptedChannel = undefined;
  }

  // Public interception API.
  fulfill(status, statusText, headers, base64body) {
    const httpChannel = this._request.httpChannel;
    this._request._fulfilled = true;
    this._interceptedChannel.synthesizeStatus(status, statusText);
    for (const header of headers) {
      this._interceptedChannel.synthesizeHeader(header.name, header.value);
      if (header.name.toLowerCase() === 'set-cookie') {
        Services.cookies.QueryInterface(Ci.nsICookieService);
        for (const cookieString of header.value.split('\n'))
          Services.cookies.setCookieStringFromHttp(httpChannel.URI, cookieString, httpChannel);
      }
    }
    const synthesized = Cc["@mozilla.org/io/string-input-stream;1"].createInstance(Ci.nsIStringInputStream);
    if (base64body)
      synthesized.setByteStringData(atob(base64body));
    this._interceptedChannel.startSynthesizedResponse(synthesized, null, null, '', false);
    this._interceptedChannel.finishSynthesizedResponse();
    this._interceptedChannel = undefined;
  }

  // Called by NetworkRequest: the controller to put in place of the service worker's one.
  interceptController() {
    return this;
  }

  // Called by NetworkObserver. Here a new url takes an internal redirect, like any other answer.
  isRedirectingToNewUrl() {
    return false;
  }

  // Called by NetworkRequest. The request is handled in shouldPrepareForIntercept() instead.
  onBeforeConnect() {
  }

  // Called by NetworkObserver. An intercepted channel is not suspended, and fails right when it is canceled.
  onCanceledWhileSuspended() {
  }

  // Called by NetworkRequest.
  onInternalRedirectReady() {
    // Resumed request is first internally redirected to a new request,
    // and then the new request is ready to be updated.
    if (!this._expectingResumedRequest)
      return;
    const httpChannel = this._request.httpChannel;
    const { method, headers, postData } = this._expectingResumedRequest;
    this._request._overriddenHeadersForRedirect = headers;
    this._expectingResumedRequest = undefined;

    if (headers)
      overrideRequestHeaders(httpChannel, headers);
    else if (this._request._pageNetwork)
      appendExtraHTTPHeaders(httpChannel, this._request._pageNetwork.combinedExtraHTTPHeaders());
    if (method)
      httpChannel.requestMethod = method;
    if (postData !== undefined)
      setPostData(httpChannel, postData, headers);
  }

  // nsINetworkInterceptController
  shouldPrepareForIntercept(aURI, channel) {
    const interceptController = this._request._shouldBypassServiceWorker() ? undefined : this._fallThroughInterceptController();
    if (interceptController && interceptController.shouldPrepareForIntercept(aURI, channel)) {
      // We assume that interceptController is a service worker if there is one,
      // and yield interception to it.
      this._shouldYieldInterceptionToServiceWorker = true;
      return true;
    }

    if (channel !== this._request.httpChannel) {
      // Not our channel? Just in case this happens, don't do anything.
      return false;
    }

    const shouldIntercept = this._shouldIntercept();
    if (!shouldIntercept) {
      // We are not intercepting - ready to issue onRequest.
      this._request._sendOnRequest(false);
      return false;
    }

    return true;
  }

  // nsINetworkInterceptController
  channelIntercepted(intercepted) {
    // Yield to a service worker if determined so in shouldPrepareForIntercept().
    const serviceWorker = this._shouldYieldInterceptionToServiceWorker ? this._fallThroughInterceptController() : undefined;
    // Clear the flag to avoid an infinite loop. After service worker, we should intercept ourselves.
    this._shouldYieldInterceptionToServiceWorker = false;

    if (serviceWorker) {
      const interceptedChannel = intercepted.QueryInterface(Ci.nsIInterceptedChannel);
      // If service worker will not actually intercept the request, we want to be called again.
      interceptedChannel.interceptAfterServiceWorkerResets();
      serviceWorker.channelIntercepted(intercepted);
      return;
    }

    this._interceptedChannel = intercepted.QueryInterface(Ci.nsIInterceptedChannel);

    const pageNetwork = this._request._pageNetwork;
    if (!pageNetwork) {
      // Just in case we disabled instrumentation while intercepting, resume and forget.
      this.resume();
      return;
    }

    // Ok, so now we have intercepted the request, let's issue onRequest.
    // If interception has been disabled while we were intercepting, resume and forget.
    const interceptionEnabled = this._shouldIntercept();
    this._request._sendOnRequest(!!interceptionEnabled);
    if (interceptionEnabled)
      pageNetwork._interceptedRequests.set(this._request.requestId, this);
    else
      this.resume();
  }

  _shouldIntercept() {
    return this._request._shouldIntercept() && this._request._usesLegacyInterception();
  }

  _fallThroughInterceptController() {
    try {
      return this._request._previousCallbacks?.getInterface(Ci.nsINetworkInterceptController);
    } catch (e) {
      return undefined;
    }
  }
}

export class NetworkObserver {
  static instance() {
    return NetworkObserver._instance || null;
  }

  constructor(targetRegistry) {
    helper.decorateAsEventEmitter(this);
    NetworkObserver._instance = this;

    this._targetRegistry = targetRegistry;

    this._channelToRequest = new Map();  // http channel -> network request
    this._expectedRedirect = new Map();  // expected redirect channel id (string) -> network request
    this._channelIdsFulfilledByServiceWorker = new Set();  // http channel ids that were fulfilled by service worker
    this._transparentRedirects = new Map();  // request id -> network request that moves to a new channel

    const protocolProxyService = Cc['@mozilla.org/network/protocol-proxy-service;1'].getService();
    this._channelProxyFilter = {
      QueryInterface: ChromeUtils.generateQI([Ci.nsIProtocolProxyChannelFilter]),
      applyFilter: (channel, defaultProxyInfo, proxyFilter) => {
        const proxy = this._targetRegistry.getProxyInfo(channel);
        if (!proxy) {
          proxyFilter.onProxyFilterResult(defaultProxyInfo);
          return;
        }
        if (this._targetRegistry.shouldBustHTTPAuthCacheForProxy(proxy))
          Services.obs.notifyObservers(null, "net:clear-active-logins");
        proxyFilter.onProxyFilterResult(protocolProxyService.newProxyInfo(
            proxy.type,
            proxy.host,
            proxy.port,
            '', /* aProxyAuthorizationHeader */
            '', /* aConnectionIsolationKey */
            Ci.nsIProxyInfo.TRANSPARENT_PROXY_RESOLVES_HOST, /* aFlags */
            UINT32_MAX, /* aFailoverTimeout */
            null, /* failover proxy */
        ));
      },
    };
    protocolProxyService.registerChannelFilter(this._channelProxyFilter, 0 /* position */);

    // Register self as ChannelEventSink to track redirects.
    ChannelEventSinkFactory.getService().registerCollector({
      _onChannelRedirect: this._onRedirect.bind(this),
    });

    this._eventListeners = [
      helper.addObserver(this._onRequest.bind(this), 'http-on-modify-request'),
      helper.addObserver(this._onBeforeConnect.bind(this), 'http-on-before-connect'),
      // Sent by Playwright's patch to nsHttpChannel, upstream Firefox has no such notification.
      helper.addObserver(this._onCanceledWhileSuspended.bind(this), 'juggler-http-channel-canceled-while-suspended'),
      helper.addObserver(this._onResponse.bind(this, false /* fromCache */), 'http-on-examine-response'),
      helper.addObserver(this._onResponse.bind(this, true /* fromCache */), 'http-on-examine-cached-response'),
      helper.addObserver(this._onResponse.bind(this, true /* fromCache */), 'http-on-examine-merged-response'),
      helper.addObserver(this._onServiceWorkerResponse.bind(this), 'service-worker-synthesized-response'),
    ];
  }

  _expectRedirect(channelId, previous) {
    this._expectedRedirect.set(channelId, previous);
  }

  _expectTransparentRedirect(request) {
    // Redirect observers are not called for a transparent redirect. The new channel
    // inherits the properties of the old one, so we leave a mark to recognize it.
    request.httpChannel.QueryInterface(Ci.nsIWritablePropertyBag2).setPropertyAsAString(TRANSPARENT_REDIRECT_PROPERTY, request.requestId);
    this._transparentRedirects.set(request.requestId, request);
  }

  _takeTransparentRedirect(httpChannel) {
    if (!this._transparentRedirects.size || !(httpChannel instanceof Ci.nsIPropertyBag2))
      return undefined;
    if (!httpChannel.hasKey(TRANSPARENT_REDIRECT_PROPERTY))
      return undefined;
    const requestId = httpChannel.getPropertyAsAString(TRANSPARENT_REDIRECT_PROPERTY);
    const request = this._transparentRedirects.get(requestId);
    // The mark is inherited by later redirects as well, but we expect a single channel.
    this._transparentRedirects.delete(requestId);
    return request;
  }

  _onRedirect(oldChannel, newChannel, flags) {
    if (!(oldChannel instanceof Ci.nsIHttpChannel) || !(newChannel instanceof Ci.nsIHttpChannel))
      return;
    const oldHttpChannel = oldChannel.QueryInterface(Ci.nsIHttpChannel);
    const newHttpChannel = newChannel.QueryInterface(Ci.nsIHttpChannel);
    const request = this._channelToRequest.get(oldHttpChannel);
    // A redirect that we have started to resume a navigation with a new url is not reported.
    if ((flags & Ci.nsIChannelEventSink.REDIRECT_INTERNAL) || request?._interceptor.isRedirectingToNewUrl()) {
      if (request)
        request._onInternalRedirect(newHttpChannel);
    } else if (flags & Ci.nsIChannelEventSink.REDIRECT_STS_UPGRADE) {
      if (request) {
        // This is an internal HSTS upgrade. The original http request is canceled, and a new
        // equivalent https request is sent. We forge 307 redirect to follow Chromium here:
        // https://source.chromium.org/chromium/chromium/src/+/main:net/url_request/url_request_http_job.cc;l=211
        request._sendOnResponse(false, 307, 'Temporary Redirect');
        this._expectRedirect(newHttpChannel.channelId + '', request);
      }
    } else {
      if (request)
        this._expectRedirect(newHttpChannel.channelId + '', request);
    }
  }

  _onRequest(channel, topic) {
    if (!(channel instanceof Ci.nsIHttpChannel))
      return;
    const httpChannel = channel.QueryInterface(Ci.nsIHttpChannel);
    const channelId = httpChannel.channelId + '';
    const redirectedFrom = this._expectedRedirect.get(channelId);
    if (redirectedFrom) {
      this._expectedRedirect.delete(channelId);
      new NetworkRequest(this, httpChannel, redirectedFrom);
    } else {
      const transparentlyRedirected = this._takeTransparentRedirect(httpChannel);
      if (transparentlyRedirected)
        transparentlyRedirected._onInternalRedirect(httpChannel);
      const redirectedRequest = this._channelToRequest.get(httpChannel);
      // Cached authentication retries skip promptAuth(), so no redirect was expected.
      if (redirectedRequest?._sentOnResponse)
        new NetworkRequest(this, httpChannel, redirectedRequest);
      else if (redirectedRequest)
        redirectedRequest._onInternalRedirectReady();
      else
        new NetworkRequest(this, httpChannel);
    }
  }

  _onBeforeConnect(channel, topic) {
    if (!(channel instanceof Ci.nsIHttpChannel))
      return;
    this._channelToRequest.get(channel.QueryInterface(Ci.nsIHttpChannel))?._onBeforeConnect();
  }

  _onCanceledWhileSuspended(channel, topic) {
    if (!(channel instanceof Ci.nsIHttpChannel))
      return;
    this._channelToRequest.get(channel.QueryInterface(Ci.nsIHttpChannel))?._interceptor.onCanceledWhileSuspended();
  }

  _onResponse(fromCache, httpChannel, topic) {
    const request = this._channelToRequest.get(httpChannel);
    if (request)
      request._sendOnResponse(fromCache);
  }

  _onServiceWorkerResponse(channel, topic) {
    if (!(channel instanceof Ci.nsIHttpChannel))
      return;
    const httpChannel = channel.QueryInterface(Ci.nsIHttpChannel);
    const channelId = httpChannel.channelId + '';
    this._channelIdsFulfilledByServiceWorker.add(channelId);
  }

  dispose() {
    this._activityDistributor.removeObserver(this);
    ChannelEventSinkFactory.unregister();
    helper.removeListeners(this._eventListeners);
  }
}

const protocolVersionNames = {
  [Ci.nsITransportSecurityInfo.TLS_VERSION_1]: 'TLS 1',
  [Ci.nsITransportSecurityInfo.TLS_VERSION_1_1]: 'TLS 1.1',
  [Ci.nsITransportSecurityInfo.TLS_VERSION_1_2]: 'TLS 1.2',
  [Ci.nsITransportSecurityInfo.TLS_VERSION_1_3]: 'TLS 1.3',
};

function getSecurityDetails(httpChannel) {
  const securityInfo = httpChannel.securityInfo;
  if (!securityInfo)
    return null;
  securityInfo.QueryInterface(Ci.nsITransportSecurityInfo);
  if (!securityInfo.serverCert)
    return null;
  return {
    protocol: protocolVersionNames[securityInfo.protocolVersion] || '<unknown>',
    subjectName: securityInfo.serverCert.commonName,
    issuer: securityInfo.serverCert.issuerCommonName,
    // Convert to seconds.
    validFrom: securityInfo.serverCert.validity.notBefore / 1000 / 1000,
    validTo: securityInfo.serverCert.validity.notAfter / 1000 / 1000,
  };
}

function readRequestPostData(httpChannel) {
  if (!(httpChannel instanceof Ci.nsIUploadChannel))
    return undefined;
  let iStream = httpChannel.uploadStream;
  if (!iStream)
    return undefined;
  const isSeekableStream = iStream instanceof Ci.nsISeekableStream;
  const isTellableStream = iStream instanceof Ci.nsITellableStream;

  // For some reason, we cannot rewind back big streams,
  // so instead we should clone them.
  const isCloneable = iStream instanceof Ci.nsICloneableInputStream;
  if (isCloneable)
    iStream = iStream.clone();

  let prevOffset;
  // Surprisingly, stream might implement `nsITellableStream` without
  // implementing the `tell` method.
  if (isSeekableStream && isTellableStream && iStream.tell) {
    prevOffset = iStream.tell();
    iStream.seek(Ci.nsISeekableStream.NS_SEEK_SET, 0);
  }

  // Read data from the stream.
  let result = undefined;
  try {
    const maxLen = iStream.available();
    // Cap at 10Mb.
    if (maxLen <= 10 * 1024 * 1024) {
      const buffer = NetUtil.readInputStreamToString(iStream, maxLen);
      result = btoa(buffer);
    }
  } catch (err) {
  }

  // Seek locks the file, so seek to the beginning only if necko hasn't
  // read it yet, since necko doesn't seek to 0 before reading (at lest
  // not till 459384 is fixed).
  if (isSeekableStream && prevOffset == 0 && !isCloneable)
    iStream.seek(Ci.nsISeekableStream.NS_SEEK_SET, 0);
  return result;
}

function requestHeaders(httpChannel) {
  const headers = [];
  httpChannel.visitRequestHeaders({
    visitHeader: (name, value) => headers.push({name, value}),
  });
  return headers;
}

// The request got its cookies before it was intercepted, and the cookie store
// could have changed since then.
function refreshCookieHeader(httpChannel) {
  if (httpChannel.loadFlags & Ci.nsIRequest.LOAD_ANONYMOUS)
    return;
  const cookie = Services.cookies.getCookieStringFromHttp(httpChannel.URI, httpChannel);
  // An empty value removes the header.
  httpChannel.setRequestHeader('Cookie', cookie, false /* merge */);
}

function overrideRequestHeaders(httpChannel, headers) {
  // Clear all headers that are overrdable.
  for (const header of requestHeaders(httpChannel)) {
    if (!isForbiddenHeader(header.name, header.value))
      httpChannel.setRequestHeader(header.name, '', false /* merge */);
  }

  // Set the non-forbidden overridden headers.
  for (const header of headers) {
    if (isForbiddenHeader(header.name, header.value))
      continue;
    httpChannel.setRequestHeader(header.name, header.value, false /* merge */);
  }
}

// Forbidden request headers according to https://developer.mozilla.org/en-US/docs/Glossary/Forbidden_request_header
// These headers cannot be set or modified programmatically.
const FORBIDDEN_HEADER_NAMES = new Set([
  'accept-charset',
  'accept-encoding',
  'access-control-request-headers',
  'access-control-request-method',
  'connection',
  'content-length',
  'cookie',
  'date',
  'dnt',
  'expect',
  'host',
  'keep-alive',
  'origin',
  'referer',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'via',
]);

// Forbidden method names for X-HTTP-Method-* headers
const FORBIDDEN_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);

function isForbiddenHeader(name, value) {
  const lowerName = name.toLowerCase();

  if (FORBIDDEN_HEADER_NAMES.has(lowerName))
    return true;

  if (lowerName.startsWith('proxy-'))
    return true;

  if (lowerName.startsWith('sec-'))
    return true;

  if (lowerName === 'x-http-method' ||
      lowerName === 'x-http-method-override' ||
      lowerName === 'x-method-override') {
    if (value && FORBIDDEN_METHODS.has(value.toUpperCase()))
      return true;
  }

  return false;
}

const redirectStatus = [301, 302, 303, 307, 308];

function filterHeadersForRedirect(headers, requestMethod, status) {
    // HTTP-redirect fetch step 13 (https://fetch.spec.whatwg.org/#http-redirect-fetch)
  if ((status === 301 || status === 302) && requestMethod === 'POST' ||
      status === 303 && !['GET', 'HEAD'].includes(requestMethod)) {
    const requestBodyHeaders = ['content-encoding', 'content-language', 'content-length', 'content-location', 'content-type'];
    return headers.filter(header => !requestBodyHeaders.includes(header.name.toLowerCase()));
  }
  return headers;
}

function causeTypeToString(causeType) {
  for (let key in Ci.nsIContentPolicy) {
    if (Ci.nsIContentPolicy[key] === causeType)
      return key;
  }
  return 'TYPE_OTHER';
}

function hasAlternativeData(channel) {
  try {
    return channel instanceof Ci.nsICacheInfoChannel && !!channel.alternativeDataType;
  } catch (e) {
    // Accessing alternativeDataType throws for some service worker responses.
    return false;
  }
}

// Resolves with an empty string if the content cannot be read.
function readOriginalCacheContent(channel) {
  return new Promise(resolve => {
    try {
      channel.getOriginalInputStream({
        onInputStreamReady: stream => {
          if (!stream) {
            resolve('');
            return;
          }
          NetUtil.asyncFetch(stream, (inputStream, status) => {
            let body = '';
            try {
              if (Components.isSuccessCode(status))
                body = NetUtil.readInputStreamToString(inputStream, inputStream.available());
            } catch (e) {
              // Empty content is reported as a closed stream.
            }
            resolve(body);
          });
        },
      });
    } catch (e) {
      resolve('');
    }
  });
}

function appendExtraHTTPHeaders(httpChannel, headers) {
  if (!headers)
    return;
  for (const header of headers)
    httpChannel.setRequestHeader(header.name, header.value, false /* merge */);
}

class ResponseStorage {
  constructor(maxTotalSize, maxResponseSize) {
    this._totalSize = 0;
    this._maxResponseSize = maxResponseSize;
    this._maxTotalSize = maxTotalSize;
    this._responses = new Map();
    this._responsesWithBody = new Set();
  }

  addResponseBody(request, body) {
    if (body.length > this._maxResponseSize) {
      this._responses.set(request.requestId, {
        evicted: true,
        body: '',
      });
      return;
    }
    let encodings = [];
    // Note: fulfilled request comes with decoded body right away.
    if ((request.httpChannel instanceof Ci.nsIEncodedChannel) && request.httpChannel.contentEncodings && !request.httpChannel.applyConversion && !request._fulfilled) {
      const encodingHeader = request.httpChannel.getResponseHeader("Content-Encoding");
      // Firefox itself skips "identity" and empty encodings when applying content
      // conversions, and there is no stream converter registered for them.
      encodings = encodingHeader.split(/\s*\t*,\s*\t*/).filter(encoding => {
        const normalized = encoding.trim().toLowerCase();
        return normalized && normalized !== 'identity' && normalized !== 'x-identity';
      });
    }
    this._responses.set(request.requestId, {
      body,
      encodings,
      httpChannel: encodings.length ? request.httpChannel : null,
    });
    this._responsesWithBody.add(request.requestId);
    this._totalSize += body.length;
    if (this._totalSize > this._maxTotalSize) {
      for (const requestId of this._responsesWithBody) {
        const response = this._responses.get(requestId);
        this._responsesWithBody.delete(requestId);
        this._totalSize -= response.body.length;
        response.body = '';
        response.evicted = true;
        response.httpChannel = null;
        if (this._totalSize < this._maxTotalSize)
          break;
      }
    }
  }

  getBase64EncodedResponse(requestId) {
    const response = this._responses.get(requestId);
    if (!response)
      throw new Error(`Request "${requestId}" is not found`);
    if (response.evicted)
      return {base64body: '', evicted: true};
    let result = response.body;
    if (response.encodings && response.encodings.length) {
      for (const encoding of response.encodings)
        result = convertString(result, encoding, 'uncompressed', response.httpChannel);
    }
    return {base64body: btoa(result)};
  }
}

function responseHead(httpChannel, fromCache, opt_statusCode, opt_statusText) {
  let headers = [];
  let status = opt_statusCode || 0;
  let statusText = opt_statusText || '';
  try {
    status = httpChannel.responseStatus;
    statusText = httpChannel.responseStatusText;
  } catch (e) {
    if (e.result !== Cr.NS_ERROR_NOT_AVAILABLE)
      console.error('Failed to read response status', e);
    return { status, statusText, headers };
  }
  const visitor = {
    visitHeader: (name, value) => headers.push({name, value}),
  };
  // Responses are cached after cookies and authentication headers are revalidated/pruned.
  // As such, do not use the original headers as that may not reflect what was actually used.
  if (!fromCache) {
    try {
      httpChannel.visitOriginalResponseHeaders(visitor);
    } catch (e) {
      if (e.result !== Cr.NS_ERROR_NOT_AVAILABLE)
        console.error('Failed to read original response headers', e);
      headers = [];
    }
  }
  if (!headers.length) {
    try {
      httpChannel.visitResponseHeaders(visitor);
    } catch (e) {
      if (e.result !== Cr.NS_ERROR_NOT_AVAILABLE)
        console.error('Failed to read response headers', e);
    }
  }
  // Cookies of a fulfilled or a cached response come merged into a single header.
  headers = headers.flatMap(header => {
    if (header.name.toLowerCase() !== 'set-cookie')
      return [header];
    return header.value.split('\n').map(value => ({ name: header.name, value }));
  });
  return { status, statusText, headers };
}

function setPostData(httpChannel, postData, headers) {
  if (!(httpChannel instanceof Ci.nsIUploadChannel2))
    return;
  const synthesized = Cc["@mozilla.org/io/string-input-stream;1"].createInstance(Ci.nsIStringInputStream);
  const body = atob(postData);
  synthesized.setByteStringData(body);

  const overriddenHeader = (lowerCaseName) => {
    if (headers) {
      for (const header of headers) {
        if (header.name.toLowerCase() === lowerCaseName) {
          return header.value;
        }
      }
    }
    return undefined;
  }
  // Clear content-length, so that upload stream resets it.
  httpChannel.setRequestHeader('content-length', '', false /* merge */);
  let contentType = overriddenHeader('content-type');
  if (contentType === undefined) {
    try {
      contentType = httpChannel.getRequestHeader('content-type');
    } catch (e) {
      if (e.result == Cr.NS_ERROR_NOT_AVAILABLE)
        contentType =  'application/octet-stream';
      else
        throw e;
    }
  }
  httpChannel.explicitSetUploadStream(synthesized, contentType, -1, httpChannel.requestMethod, false);
}

function convertString(s, source, dest, request) {
  const is = Cc["@mozilla.org/io/string-input-stream;1"].createInstance(
    Ci.nsIStringInputStream
  );
  is.setByteStringData(s);
  const listener = Cc["@mozilla.org/network/stream-loader;1"].createInstance(
    Ci.nsIStreamLoader
  );
  let result = [];
  listener.init({
    onStreamComplete: function onStreamComplete(
      loader,
      context,
      status,
      length,
      data
    ) {
      const array = Array.from(data);
      const kChunk = 100000;
      for (let i = 0; i < length; i += kChunk) {
        const len = Math.min(kChunk, length - i);
        const chunk = String.fromCharCode.apply(this, array.slice(i, i + len));
        result.push(chunk);
      }
    },
  });
  const converter = Cc["@mozilla.org/streamConverters;1"].getService(
    Ci.nsIStreamConverterService
  ).asyncConvertData(
    source,
    dest,
    listener,
    null
  );
  converter.onStartRequest(request, null);
  converter.onDataAvailable(request, is, 0, s.length);
  converter.onStopRequest(request, null, null);
  return result.join('');
}

const errorMap = {
  'aborted': Cr.NS_ERROR_ABORT,
  'accessdenied': Cr.NS_ERROR_PORT_ACCESS_NOT_ALLOWED,
  'addressunreachable': Cr.NS_ERROR_UNKNOWN_HOST,
  'blockedbyclient': Cr.NS_ERROR_FAILURE,
  'blockedbyresponse': Cr.NS_ERROR_FAILURE,
  'connectionaborted': Cr.NS_ERROR_NET_INTERRUPT,
  'connectionclosed': Cr.NS_ERROR_FAILURE,
  'connectionfailed': Cr.NS_ERROR_FAILURE,
  'connectionrefused': Cr.NS_ERROR_CONNECTION_REFUSED,
  'connectionreset': Cr.NS_ERROR_NET_RESET,
  'internetdisconnected': Cr.NS_ERROR_OFFLINE,
  'namenotresolved': Cr.NS_ERROR_UNKNOWN_HOST,
  'timedout': Cr.NS_ERROR_NET_TIMEOUT,
  'failed': Cr.NS_ERROR_FAILURE,
};

PageNetwork.Events = {
  Request: Symbol('PageNetwork.Events.Request'),
  Response: Symbol('PageNetwork.Events.Response'),
  RequestFinished: Symbol('PageNetwork.Events.RequestFinished'),
  RequestFailed: Symbol('PageNetwork.Events.RequestFailed'),
};
