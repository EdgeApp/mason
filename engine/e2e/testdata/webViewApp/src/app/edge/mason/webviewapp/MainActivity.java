package app.edge.mason.webviewapp;

import android.app.Activity;
import android.os.Bundle;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * One full-screen WebView, for e2e/androidWebPage.e2e.ts. The launch intent's
 * extras are the page to load ("url") and whether the WebView can be debugged
 * ("debug").
 */
public final class MainActivity extends Activity {
  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    WebView.setWebContentsDebuggingEnabled(getIntent().getBooleanExtra("debug", false));
    WebView view = new WebView(this);
    view.getSettings().setJavaScriptEnabled(true);
    view.setWebViewClient(new WebViewClient());
    view.setFitsSystemWindows(true);
    setContentView(view);
    String url = getIntent().getStringExtra("url");
    if (url != null) view.loadUrl(url);
  }
}
