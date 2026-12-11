package com.kinvps.app

import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.ProgressBar
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import com.google.android.material.appbar.MaterialToolbar

/**
 * KINVPS for Android: a full-screen WebView client for the KINVPS panel.
 *
 * The panel runs on your VPS (or the deb systemd service); this app just
 * connects to it. Enter the same address you would open in a browser
 * (for example http://192.168.1.10:8080 or https://panel.example.com),
 * or tunnel it with Tailscale and use the tailnet address.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var web: WebView
    private lateinit var setup: View
    private lateinit var urlInput: EditText
    private lateinit var progress: ProgressBar
    private val prefs by lazy { getSharedPreferences("kinvps", Context.MODE_PRIVATE) }
    private var fileChooser: ValueCallback<Array<Uri>>? = null
    private val fileChooserRequest = 1001

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        setSupportActionBar(findViewById<MaterialToolbar>(R.id.toolbar))

        web = findViewById(R.id.webview)
        setup = findViewById(R.id.setup)
        urlInput = findViewById(R.id.serverUrl)
        progress = findViewById(R.id.progress)

        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            userAgentString = "$userAgentString KINVPS-Android"
        }
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true)

        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url
                return if (uri.scheme == "http" || uri.scheme == "https") {
                    false
                } else {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    } catch (_: ActivityNotFoundException) {
                        toast("No app can open $uri")
                    }
                    true
                }
            }

            override fun onPageFinished(view: WebView, url: String) {
                progress.visibility = View.GONE
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError,
            ) {
                if (request.isForMainFrame) {
                    progress.visibility = View.GONE
                    toast("Can't reach ${request.url.host ?: "server"}")
                    showSetup(request.url.toString())
                }
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progress.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
            }

            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                fileChooser?.onReceiveValue(null)
                fileChooser = callback
                return try {
                    startActivityForResult(params.createIntent(), fileChooserRequest)
                    true
                } catch (_: ActivityNotFoundException) {
                    fileChooser = null
                    false
                }
            }
        }

        web.setDownloadListener(DownloadListener { url, userAgent, _, mimeType, _ ->
            enqueueDownload(url, userAgent, mimeType)
        })

        findViewById<View>(R.id.connect).setOnClickListener {
            val raw = urlInput.text.toString().trim()
            if (raw.isEmpty()) {
                toast("Enter your server address")
                return@setOnClickListener
            }
            val url = if (raw.startsWith("http://") || raw.startsWith("https://")) raw else "http://$raw"
            prefs.edit().putString("server", url).apply()
            open(url)
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    web.visibility == View.VISIBLE && web.canGoBack() -> web.goBack()
                    web.visibility == View.VISIBLE -> showSetup(prefs.getString("server", null))
                    else -> finish()
                }
            }
        })

        val saved = prefs.getString("server", null)
        if (saved.isNullOrBlank()) showSetup(null) else open(saved)
    }

    override fun onCreateOptionsMenu(menu: Menu): Boolean {
        menuInflater.inflate(R.menu.main, menu)
        return true
    }

    override fun onOptionsItemSelected(item: MenuItem): Boolean = when (item.itemId) {
        R.id.action_reload -> {
            if (web.visibility == View.VISIBLE) web.reload()
            true
        }
        R.id.action_change_server -> {
            showSetup(prefs.getString("server", null))
            true
        }
        else -> super.onOptionsItemSelected(item)
    }

    @Deprecated("Deprecated in Android, still used by the WebView file chooser")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == fileChooserRequest) {
            fileChooser?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
            fileChooser = null
        }
    }

    private fun open(url: String) {
        setup.visibility = View.GONE
        web.visibility = View.VISIBLE
        progress.visibility = View.VISIBLE
        web.loadUrl(url)
    }

    private fun showSetup(url: String?) {
        web.visibility = View.GONE
        setup.visibility = View.VISIBLE
        progress.visibility = View.GONE
        urlInput.setText(url ?: "")
        urlInput.setSelection(urlInput.text.length)
    }

    private fun enqueueDownload(url: String, userAgent: String, mimeType: String?) {
        val uri = Uri.parse(url)
        val name = uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() } ?: "kinvps-download"
        val request = DownloadManager.Request(uri).apply {
            mimeType?.let { setMimeType(it) }
            addRequestHeader("User-Agent", userAgent)
            CookieManager.getInstance().getCookie(url)?.let { addRequestHeader("Cookie", it) }
            setTitle(name)
            setDescription("Downloaded from KINVPS")
            setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
        }
        val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
        try {
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            dm.enqueue(request)
        } catch (_: Exception) {
            request.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, name)
            dm.enqueue(request)
        }
        toast("Downloading $name")
    }

    private fun toast(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
    }
}
