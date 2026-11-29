package com.snowbeats.metadata

import android.Manifest
import android.app.Activity
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.MediaScannerConnection
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.StatFs
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.util.Log
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.yausername.ffmpeg.FFmpeg
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDLRequest
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.URLDecoder
import java.util.Locale

private data class YouTubeClientStrategy(
  val name: String,
  val extractorArgs: String? = null,
  val extraOptions: List<Pair<String, String?>> = emptyList()
)

private data class PreviewStreamSelection(
  val isAudioOnly: Boolean,
  val streamUrl: String?,
  val headers: Map<String, String>
)

// Motor nativo de extracción y descarga exclusivo para YouTube basado únicamente en yt-dlp + FFmpeg
object SnowDownloaderEngine {
  private const val TAG = "SnowDownloaderEngine"
  private const val PREFS_NAME = "snow_beats_storage_prefs"
  private const val KEY_SAF_TREE_URI = "saf_tree_uri"
  private const val KEY_LAST_YTDLP_UPDATE_MS = "last_ytdlp_update_ms"
  private const val YTDLP_UPDATE_INTERVAL_MS = 24L * 60L * 60L * 1000L
  const val SAF_TREE_REQUEST_CODE = 5092
  const val LEGACY_STORAGE_REQUEST_CODE = 5091

  @Volatile
  private var initialized = false
  @Volatile
  private var updatedThisSession = false
  @Volatile
  private var lastWorkingStrategyName: String? = null
  private val initLock = Any()
  private val updateLock = Any()

  private val allowedYouTubeHosts = listOf(
    "youtube.com",
    "youtu.be",
    "music.youtube.com",
    "youtube-nocookie.com"
  )

  fun ensureInitialized(context: Context) {
    if (initialized) return
    synchronized(initLock) {
      if (initialized) return
      val appCtx = context.applicationContext
      val nativeLibDir = appCtx.applicationInfo.nativeLibraryDir
      val pythonLib = File(nativeLibDir, "libpython.zip.so")

      try {
        YoutubeDL.getInstance().init(appCtx)
      } catch (e: Exception) {
        val causeChain = buildCauseChain(e)
        Log.e(TAG, "Error inicializando YoutubeDL (nativeLibDir=$nativeLibDir): $causeChain", e)
        if (!pythonLib.exists()) {
          throw IllegalStateException(
            "Faltan librerías nativas de yt-dlp (libpython.zip.so no extraída en APK). " +
              "Ejecuta 'npx expo prebuild --clean' y 'npx expo run:android' para aplicar useLegacyPackaging=true.",
            e
          )
        }
        throw IllegalStateException("No se pudo inicializar yt-dlp: $causeChain", e)
      }

      try {
        FFmpeg.getInstance().init(appCtx)
      } catch (e: Exception) {
        Log.w(TAG, "FFmpeg no disponible: ${buildCauseChain(e)}")
      }
      initialized = true

      // Actualiza el binario yt-dlp cada 24h para mantenerse compatible con cambios de YouTube
      maybeUpdateYtDlp(appCtx, force = false)
    }
  }

  private fun maybeUpdateYtDlp(context: Context, force: Boolean): Boolean {
    synchronized(updateLock) {
      val appCtx = context.applicationContext
      if (!isNetworkAvailable(appCtx)) return false
      val prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      val lastUpdate = prefs.getLong(KEY_LAST_YTDLP_UPDATE_MS, 0L)
      val now = System.currentTimeMillis()

      if (!force && (now - lastUpdate) < YTDLP_UPDATE_INTERVAL_MS) {
        return false
      }
      if (force && updatedThisSession) {
        return false
      }

      return try {
        Log.i(TAG, "Actualizando binario interno de yt-dlp (force=$force)...")
        YoutubeDL.getInstance().updateYoutubeDL(appCtx)
        updatedThisSession = true
        prefs.edit().putLong(KEY_LAST_YTDLP_UPDATE_MS, now).apply()
        Log.i(TAG, "yt-dlp actualizado correctamente.")
        true
      } catch (e: Exception) {
        Log.w(TAG, "No se pudo actualizar yt-dlp: ${buildCauseChain(e)}")
        false
      }
    }
  }

  private fun buildCauseChain(throwable: Throwable): String {
    val parts = mutableListOf<String>()
    var cur: Throwable? = throwable
    var depth = 0
    while (cur != null && depth < 6) {
      val msg = cur.message?.trim()
      if (!msg.isNullOrEmpty() && !parts.contains(msg)) {
        parts.add(msg)
      }
      cur = cur.cause
      depth++
    }
    return if (parts.isEmpty()) throwable.javaClass.simpleName else parts.joinToString(" -> ")
  }

  fun isNetworkAvailable(context: Context): Boolean {
    return try {
      val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        val network = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(network) ?: return false
        caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
      } else {
        @Suppress("DEPRECATION")
        cm.activeNetworkInfo?.isConnected == true
      }
    } catch (_: Exception) {
      true
    }
  }

  // Obtiene la URI persistida de SAF si el usuario concedió acceso a una carpeta
  fun getPersistedSafTreeUri(context: Context): Uri? {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val saved = prefs.getString(KEY_SAF_TREE_URI, null) ?: return null
    val uri = try { Uri.parse(saved) } catch (_: Exception) { return null }
    val stillGranted = context.contentResolver.persistedUriPermissions.any { perm ->
      perm.uri == uri && perm.isWritePermission
    }
    return if (stillGranted) uri else null
  }

  // Guarda el permiso persistente devuelto por ACTION_OPEN_DOCUMENT_TREE (compatible con HyperOS)
  fun handleSafResult(context: Context, resultCode: Int, data: Intent?): Boolean {
    if (resultCode != Activity.RESULT_OK) return false
    val treeUri = data?.data ?: return false
    return try {
      val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
      context.contentResolver.takePersistableUriPermission(treeUri, flags)
      context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        .edit()
        .putString(KEY_SAF_TREE_URI, treeUri.toString())
        .apply()
      true
    } catch (e: Exception) {
      Log.e(TAG, "No se pudo persistir permiso SAF: ${e.message}", e)
      false
    }
  }

  fun hasStorageWritePermission(context: Context): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      Environment.isExternalStorageManager() || getPersistedSafTreeUri(context) != null
    } else {
      ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.WRITE_EXTERNAL_STORAGE
      ) == PackageManager.PERMISSION_GRANTED
    }
  }

  fun launchStoragePermissionRequest(activity: Activity?): Boolean {
    if (activity == null) return false
    if (hasStorageWritePermission(activity)) return true

    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      try {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
          addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION or
              Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
              Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
              Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
          )
          val initialUri = DocumentsContract.buildDocumentUri(
            "com.android.externalstorage.documents",
            "primary:Music"
          )
          putExtra(DocumentsContract.EXTRA_INITIAL_URI, initialUri)
        }
        activity.startActivityForResult(intent, SAF_TREE_REQUEST_CODE)
        true
      } catch (e: Exception) {
        Log.e(TAG, "Error lanzando ACTION_OPEN_DOCUMENT_TREE: ${e.message}", e)
        false
      }
    } else {
      ActivityCompat.requestPermissions(
        activity,
        arrayOf(
          Manifest.permission.WRITE_EXTERNAL_STORAGE,
          Manifest.permission.READ_EXTERNAL_STORAGE
        ),
        LEGACY_STORAGE_REQUEST_CODE
      )
      true
    }
  }

  private fun cleanRelativePath(displayPath: String): String {
    val cleaned = displayPath
      .trim()
      .replace("\\", "/")
      .removePrefix("Almacenamiento interno/")
      .removePrefix("Almacenamiento interno")
      .removePrefix("/storage/emulated/0/")
      .removePrefix("/")
      .replace("..", "")
      .trim('/')
    return cleaned.ifBlank { "Snow beats/Download" }
  }

  fun resolveTargetDirectory(displayPath: String): File {
    val root = Environment.getExternalStorageDirectory()
    return File(root, cleanRelativePath(displayPath))
  }

  private fun getAvailableSpaceBytes(dir: File): Long {
    return try {
      val checkDir = if (dir.exists()) dir else Environment.getExternalStorageDirectory()
      val stat = StatFs(checkDir.absolutePath)
      stat.availableBytes
    } catch (_: Exception) {
      Long.MAX_VALUE
    }
  }

  // Acepta exclusivamente URLs de YouTube (youtube.com, youtu.be, music.youtube.com, m.youtube.com)
  fun isAllowedYouTubeUrl(url: String): Boolean {
    return try {
      val parsed = Uri.parse(url.trim())
      val scheme = parsed.scheme?.lowercase(Locale.US)
      if (scheme != "http" && scheme != "https") return false
      val host = (parsed.host ?: "").lowercase(Locale.US).removePrefix("www.").removePrefix("m.")
      allowedYouTubeHosts.any { allowed -> host == allowed || host.endsWith(".$allowed") }
    } catch (_: Exception) {
      false
    }
  }

  private fun detectYouTubeLabel(url: String): String {
    return try {
      val host = (Uri.parse(url).host ?: "").lowercase(Locale.US)
      if (host.startsWith("music.")) "YouTube Music" else "YouTube"
    } catch (_: Exception) {
      "YouTube"
    }
  }

  // Extrae la URL real si el usuario pegó una redirección de Google Search
  private fun unwrapGoogleRedirect(rawUrl: String): String {
    val trimmed = rawUrl.trim()
    return try {
      val uri = Uri.parse(trimmed)
      val host = (uri.host ?: "").lowercase(Locale.US)
      if (host.contains("google.") && (uri.path ?: "").startsWith("/url")) {
        val inner = uri.getQueryParameter("url") ?: uri.getQueryParameter("q")
        if (!inner.isNullOrBlank()) {
          val decoded = try { URLDecoder.decode(inner, "UTF-8") } catch (_: Exception) { inner }
          if (decoded.startsWith("http://") || decoded.startsWith("https://")) {
            return decoded.trim()
          }
        }
      }
      trimmed
    } catch (_: Exception) {
      trimmed
    }
  }

  // Limpia parámetros de rastreo (?si=, ?pp=, ?feature=, ?utm_*) preservando v, list, index y t
  private fun normalizeYouTubeUrl(rawUrl: String): String {
    val unwrapped = unwrapGoogleRedirect(rawUrl)
    return try {
      val uri = Uri.parse(unwrapped)
      val host = (uri.host ?: "").lowercase(Locale.US).removePrefix("www.").removePrefix("m.")
      val path = uri.path ?: ""

      // Enlaces cortos youtu.be/<id>?si=...
      if (host == "youtu.be") {
        val videoId = path.trim('/').substringBefore('/')
        if (videoId.isNotBlank()) {
          val listId = uri.getQueryParameter("list")
          val builder = Uri.Builder()
            .scheme("https")
            .authority("www.youtube.com")
            .path("/watch")
            .appendQueryParameter("v", videoId)
          if (!listId.isNullOrBlank()) {
            builder.appendQueryParameter("list", listId)
          }
          return builder.build().toString()
        }
      }

      // Enlaces youtube.com/watch o playlist o shorts o music.youtube.com
      val keepParams = setOf("v", "list", "index")
      val cleanBuilder = uri.buildUpon().clearQuery()
      for (name in uri.queryParameterNames) {
        if (keepParams.contains(name.lowercase(Locale.US))) {
          val value = uri.getQueryParameter(name)
          if (!value.isNullOrBlank()) {
            cleanBuilder.appendQueryParameter(name, value)
          }
        }
      }
      cleanBuilder.build().toString()
    } catch (_: Exception) {
      unwrapped
    }
  }

  // Clientes Innertube de YouTube ordenados por estabilidad en Android (sin necesidad de PO Token ni cookies)
  private fun buildYouTubeStrategies(): List<YouTubeClientStrategy> {
    val base = listOf(
      YouTubeClientStrategy(
        name = "yt_android_vr",
        extractorArgs = "youtube:player_client=android_vr"
      ),
      YouTubeClientStrategy(
        name = "yt_android_sdkless",
        extractorArgs = "youtube:player_client=android_sdkless"
      ),
      YouTubeClientStrategy(
        name = "yt_ios",
        extractorArgs = "youtube:player_client=ios"
      ),
      YouTubeClientStrategy(
        name = "yt_tv_embedded",
        extractorArgs = "youtube:player_client=tv_embedded"
      ),
      YouTubeClientStrategy(
        name = "yt_tv_android_vr",
        extractorArgs = "youtube:player_client=tv,android_vr"
      ),
      YouTubeClientStrategy(
        name = "yt_mweb",
        extractorArgs = "youtube:player_client=mweb"
      ),
      YouTubeClientStrategy(
        name = "yt_default"
      )
    )

    val preferred = lastWorkingStrategyName ?: return base
    val matched = base.firstOrNull { it.name == preferred } ?: return base
    return listOf(matched) + base.filter { it.name != preferred }
  }

  private fun applyStrategyToRequest(request: YoutubeDLRequest, strategy: YouTubeClientStrategy) {
    if (!strategy.extractorArgs.isNullOrBlank()) {
      request.addOption("--extractor-args", strategy.extractorArgs)
    }
    for ((opt, value) in strategy.extraOptions) {
      if (value != null) request.addOption(opt, value) else request.addOption(opt)
    }
  }

  private fun isRetryableYouTubeError(e: Exception): Boolean {
    val raw = buildCauseChain(e).lowercase(Locale.US)
    return raw.contains("403") ||
      raw.contains("forbidden") ||
      raw.contains("sign in") ||
      raw.contains("confirm you're not a bot") ||
      raw.contains("bot") ||
      raw.contains("nsig") ||
      raw.contains("sabr") ||
      raw.contains("po token") ||
      raw.contains("requested format is not available") ||
      raw.contains("unable to extract") ||
      raw.contains("player response") ||
      raw.contains("empty media response")
  }

  // Extrae metadatos, streaming de vista previa y calidades reales exclusivamente de YouTube usando yt-dlp
  fun extractMediaInfo(context: Context, rawUrl: String): Map<String, Any?> {
    val trimmed = rawUrl.trim()
    if (trimmed.isEmpty()) {
      return mapOf(
        "ok" to false,
        "errorCode" to "EMPTY_URL",
        "errorMessage" to "Ingresa un enlace de YouTube."
      )
    }

    val normalized = normalizeYouTubeUrl(trimmed)
    if (!isAllowedYouTubeUrl(normalized)) {
      return mapOf(
        "ok" to false,
        "errorCode" to "UNSUPPORTED_URL",
        "errorMessage" to "Solo se admiten enlaces de YouTube (youtube.com, youtu.be o music.youtube.com)."
      )
    }

    if (!isNetworkAvailable(context)) {
      return mapOf(
        "ok" to false,
        "errorCode" to "NO_INTERNET",
        "errorMessage" to "Sin conexión a internet. Verifica tu Wi-Fi o datos móviles e intenta nuevamente."
      )
    }

    val platformLabel = detectYouTubeLabel(normalized)

    return try {
      ensureInitialized(context)

      val strategies = buildYouTubeStrategies()
      var rawOut = ""
      var bestMaxHeight = -1
      var bestStrategyName: String? = null
      var lastException: Exception? = null
      var didForceUpdate = false

      var idx = 0
      while (idx < strategies.size) {
        val strategy = strategies[idx]
        try {
          val request = YoutubeDLRequest(normalized).apply {
            addOption("--dump-single-json")
            addOption("--no-warnings")
            addOption("--flat-playlist")
            addOption("--no-check-certificates")
            addOption("--geo-bypass")
            addOption("--force-ipv4")
            applyStrategyToRequest(this, strategy)
          }
          val response = YoutubeDL.getInstance().execute(request, "extract_${System.currentTimeMillis()}")
          val out = response.out?.trim() ?: ""
          if (out.isNotBlank()) {
            val (isPl, maxH) = inspectJsonResolution(out)
            if (isPl || maxH >= 720) {
              rawOut = out
              bestMaxHeight = maxH
              bestStrategyName = strategy.name
              lastException = null
              break
            }
            if (maxH > bestMaxHeight || rawOut.isBlank()) {
              rawOut = out
              bestMaxHeight = maxH
              bestStrategyName = strategy.name
              lastException = null
            }
            Log.i(TAG, "YouTube strategy=${strategy.name} devolvió máx ${maxH}p, buscando cliente con HD...")
          }
        } catch (e: Exception) {
          if (rawOut.isBlank()) lastException = e
          Log.w(TAG, "extractMediaInfo fallo (strategy=${strategy.name}): ${buildCauseChain(e)}")
          if (!didForceUpdate && isRetryableYouTubeError(e)) {
            didForceUpdate = true
            if (maybeUpdateYtDlp(context, force = true)) {
              continue
            }
          }
        }
        idx++
      }

      if (bestStrategyName != null) {
        lastWorkingStrategyName = bestStrategyName
      }

      if (rawOut.isBlank()) {
        if (lastException != null) {
          val (code, msg) = classifyError(lastException, context)
          return mapOf(
            "ok" to false,
            "errorCode" to code,
            "errorMessage" to msg
          )
        }
        return mapOf(
          "ok" to false,
          "errorCode" to "EMPTY_RESPONSE",
          "errorMessage" to "yt-dlp no devolvió información para este enlace de YouTube."
        )
      }

      val jsonLine = rawOut.lineSequence().lastOrNull { it.trim().startsWith("{") } ?: rawOut
      val root = JSONObject(jsonLine)
      val type = root.optString("_type", "video")
      val hostDomain = Uri.parse(normalized).host ?: "youtube.com"

      // Caso 1: Lista de reproducción de YouTube
      if (type == "playlist" || root.has("entries")) {
        val entriesArr = root.optJSONArray("entries") ?: JSONArray()
        val items = mutableListOf<Map<String, Any?>>()
        for (i in 0 until entriesArr.length()) {
          val entry = entriesArr.optJSONObject(i) ?: continue
          val entryId = entry.optString("id", "item_$i")
          val entryTitle = entry.optString("title", "Elemento ${i + 1}")
          if (entryTitle == "[Deleted video]" || entryTitle == "[Private video]") continue
          val entryDuration = entry.optDouble("duration", 0.0).takeIf { !it.isNaN() } ?: 0.0
          val rawEntryUrl = entry.optString("url").ifBlank { entry.optString("webpage_url") }
          val entryUrl = when {
            rawEntryUrl.startsWith("http://") || rawEntryUrl.startsWith("https://") -> normalizeYouTubeUrl(rawEntryUrl)
            entryId.isNotBlank() -> "https://www.youtube.com/watch?v=$entryId"
            else -> normalized
          }
          val thumb = extractBestThumbnail(entry) ?: if (entryId.length == 11) {
            "https://i.ytimg.com/vi/$entryId/hqdefault.jpg"
          } else null

          items.add(
            mapOf(
              "id" to entryId,
              "index" to (items.size + 1),
              "title" to entryTitle,
              "artist" to entry.optString("uploader", entry.optString("channel", platformLabel)),
              "duration" to entryDuration,
              "thumbnail" to thumb,
              "url" to entryUrl
            )
          )
        }

        return mapOf(
          "ok" to true,
          "isPlaylist" to true,
          "isAudioOnly" to false,
          "extractionSource" to "yt-dlp",
          "title" to root.optString("title", "Lista de YouTube"),
          "uploader" to root.optString("uploader", platformLabel),
          "domain" to hostDomain,
          "platform" to platformLabel,
          "thumbnail" to (extractBestThumbnail(root) ?: items.firstOrNull()?.get("thumbnail")),
          "duration" to 0.0,
          "url" to normalized,
          "directStreamUrl" to null,
          "previewStreamUrl" to null,
          "previewHeaders" to emptyMap<String, String>(),
          "entries" to items,
          "audioFormats" to buildStandardPlaylistAudioFormats(),
          "videoFormats" to buildStandardPlaylistVideoFormats()
        )
      }

      // Caso 2: Video o pista individual de YouTube
      val parsedFormats = parseFormats(root)
      val previewInfo = pickPreviewStream(root)

      mapOf(
        "ok" to true,
        "isPlaylist" to false,
        "isAudioOnly" to previewInfo.isAudioOnly,
        "extractionSource" to "yt-dlp",
        "title" to root.optString("title", "Sin título"),
        "uploader" to root.optString("uploader", root.optString("channel", platformLabel)),
        "domain" to hostDomain,
        "platform" to platformLabel,
        "thumbnail" to extractBestThumbnail(root),
        "duration" to (root.optDouble("duration", 0.0).takeIf { !it.isNaN() } ?: 0.0),
        "url" to normalizeYouTubeUrl(root.optString("webpage_url", normalized)),
        "directStreamUrl" to null,
        "previewStreamUrl" to previewInfo.streamUrl,
        "previewHeaders" to previewInfo.headers,
        "entries" to emptyList<Map<String, Any?>>(),
        "audioFormats" to parsedFormats.first,
        "videoFormats" to parsedFormats.second
      )
    } catch (e: Exception) {
      val (code, msg) = classifyError(e, context)
      mapOf(
        "ok" to false,
        "errorCode" to code,
        "errorMessage" to msg
      )
    }
  }

  private fun inspectJsonResolution(rawOut: String): Pair<Boolean, Int> {
    return try {
      val jsonLine = rawOut.lineSequence().lastOrNull { it.trim().startsWith("{") } ?: rawOut
      val root = JSONObject(jsonLine)
      val type = root.optString("_type", "video")
      if (type == "playlist" || root.has("entries")) {
        return Pair(true, 0)
      }
      var maxH = root.optInt("height", 0)
      val formats = root.optJSONArray("formats")
      if (formats != null) {
        for (i in 0 until formats.length()) {
          val f = formats.optJSONObject(i) ?: continue
          val vcodec = f.optString("vcodec", "none")
          if (vcodec != "none") {
            val h = f.optInt("height", 0)
            if (h > maxH) maxH = h
          }
        }
      }
      Pair(false, maxH)
    } catch (_: Exception) {
      Pair(false, 0)
    }
  }

  private fun extractBestThumbnail(obj: JSONObject): String? {
    val direct = obj.optString("thumbnail")
    if (direct.startsWith("http")) return direct
    val arr = obj.optJSONArray("thumbnails") ?: return null
    for (i in arr.length() - 1 downTo 0) {
      val item = arr.optJSONObject(i) ?: continue
      val u = item.optString("url")
      if (u.startsWith("http")) return u
    }
    return null
  }

  private fun parseHttpHeadersJson(obj: JSONObject?): Map<String, String> {
    if (obj == null) return emptyMap()
    val out = LinkedHashMap<String, String>()
    val keys = obj.keys()
    while (keys.hasNext()) {
      val k = keys.next()
      val v = obj.optString(k, "").trim()
      if (k.isNotBlank() && v.isNotBlank()) {
        out[k] = v
      }
    }
    return out
  }

  private fun pickPreviewStream(root: JSONObject): PreviewStreamSelection {
    val rootHeaders = parseHttpHeadersJson(root.optJSONObject("http_headers"))
    val formats = root.optJSONArray("formats")
    if (formats == null || formats.length() == 0) {
      val direct = root.optString("url").takeIf { it.startsWith("http") }
      val vcodec = root.optString("vcodec", "none")
      val isAudioOnly = vcodec == "none"
      return PreviewStreamSelection(isAudioOnly, direct, rootHeaders)
    }

    var bestProgressiveVideo: String? = null
    var bestProgressiveHeaders: Map<String, String> = rootHeaders
    var bestProgressiveHeight = 0
    var bestAnyVideo: String? = null
    var bestAnyVideoHeaders: Map<String, String> = rootHeaders
    var bestAudioOnly: String? = null
    var bestAudioHeaders: Map<String, String> = rootHeaders
    var bestAudioAbr = 0.0

    for (i in 0 until formats.length()) {
      val f = formats.optJSONObject(i) ?: continue
      val u = f.optString("url")
      if (!u.startsWith("http")) continue
      val protocol = f.optString("protocol", "")
      if (protocol.contains("mhtml")) continue

      val vcodec = f.optString("vcodec", "none")
      val acodec = f.optString("acodec", "none")
      val ext = f.optString("ext", "")
      val height = f.optInt("height", 0)
      val abr = f.optDouble("abr", 0.0).takeIf { !it.isNaN() } ?: 0.0
      val fmtHeaders = parseHttpHeadersJson(f.optJSONObject("http_headers")).ifEmpty { rootHeaders }

      if (vcodec != "none" && acodec != "none") {
        if (ext == "mp4" && height in 240..720 && height >= bestProgressiveHeight) {
          bestProgressiveHeight = height
          bestProgressiveVideo = u
          bestProgressiveHeaders = fmtHeaders
        } else if (bestAnyVideo == null) {
          bestAnyVideo = u
          bestAnyVideoHeaders = fmtHeaders
        }
      } else if (vcodec == "none" && acodec != "none") {
        if (abr >= bestAudioAbr) {
          bestAudioAbr = abr
          bestAudioOnly = u
          bestAudioHeaders = fmtHeaders
        }
      }
    }

    if (bestProgressiveVideo != null) {
      return PreviewStreamSelection(false, bestProgressiveVideo, bestProgressiveHeaders)
    }
    if (bestAnyVideo != null) {
      return PreviewStreamSelection(false, bestAnyVideo, bestAnyVideoHeaders)
    }
    if (bestAudioOnly != null) {
      return PreviewStreamSelection(true, bestAudioOnly, bestAudioHeaders)
    }

    val fallback = root.optString("url").takeIf { it.startsWith("http") }
    return PreviewStreamSelection(false, fallback, rootHeaders)
  }

  // Extrae todos los formatos de YouTube ordenados de menor a mayor calidad
  private fun parseFormats(root: JSONObject): Pair<List<Map<String, Any?>>, List<Map<String, Any?>>> {
    val formats = root.optJSONArray("formats") ?: JSONArray()
    val duration = root.optDouble("duration", 0.0).takeIf { !it.isNaN() } ?: 0.0

    val audioByKbps = mutableMapOf<Int, MutableMap<String, Any?>>()
    val videoByHeight = mutableMapOf<Int, MutableMap<String, Any?>>()

    var bestAudioSize = 0L

    for (i in 0 until formats.length()) {
      val f = formats.optJSONObject(i) ?: continue
      val formatId = f.optString("format_id")
      if (formatId.isBlank()) continue
      val ext = f.optString("ext", "")
      if (ext == "mhtml" || ext == "jpg" || ext == "webp") continue

      val vcodec = f.optString("vcodec", "none")
      val acodec = f.optString("acodec", "none")
      val height = f.optInt("height", 0)
      val fps = f.optInt("fps", 0)
      val abr = f.optDouble("abr", 0.0).takeIf { !it.isNaN() } ?: 0.0
      val tbr = f.optDouble("tbr", 0.0).takeIf { !it.isNaN() } ?: 0.0
      val rawSize = f.optLong("filesize", f.optLong("filesize_approx", 0L))
      val estimatedSize = if (rawSize > 0L) rawSize else ((tbr * 1000.0 / 8.0) * duration).toLong()

      if (vcodec == "none" && acodec != "none") {
        if (estimatedSize > bestAudioSize) bestAudioSize = estimatedSize
        val kbps = (if (abr > 0) abr else tbr).toInt().coerceAtLeast(48)
        val bucket = when {
          kbps <= 64 -> 64
          kbps <= 128 -> 128
          kbps <= 192 -> 192
          kbps <= 256 -> 256
          else -> 320
        }
        val existing = audioByKbps[bucket]
        if (existing == null || ext == "m4a") {
          audioByKbps[bucket] = mutableMapOf(
            "id" to "audio_${bucket}_${formatId}",
            "formatId" to "bestaudio[ext=m4a]/bestaudio/best",
            "mediaType" to "audio",
            "label" to "MP3 ${bucket} kbps",
            "ext" to "mp3",
            "qualityRank" to bucket,
            "audioQuality" to "${bucket}K",
            "filesize" to estimatedSize
          )
        }
      } else if (vcodec != "none" && height > 0) {
        val existing = videoByHeight[height]
        val existingIsMp4 = (existing?.get("ext") as? String) == "mp4"
        if (existing == null || (ext == "mp4" && !existingIsMp4)) {
          val labelPrefix = when {
            height <= 360 -> "Rápido (${height}p)"
            height <= 480 -> "Estándar (${height}p)"
            height <= 720 -> "Alta calidad (${height}p)"
            height <= 1080 -> "Full HD (${height}p)"
            height <= 1440 -> "2K (${height}p)"
            else -> "4K (${height}p)"
          }
          val totalSize = if (acodec == "none" && estimatedSize > 0L) {
            estimatedSize + bestAudioSize
          } else {
            estimatedSize
          }
          val selector = if (height >= 480) {
            "bestvideo[height<=${height}][height>=480][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=${height}][height>=480]+bestaudio/best[height<=${height}][height>=480]/best[height<=${height}]"
          } else {
            "bestvideo[height<=${height}][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=${height}]+bestaudio/best[height<=${height}]/best"
          }
          videoByHeight[height] = mutableMapOf(
            "id" to "video_${height}_${formatId}",
            "formatId" to selector,
            "mediaType" to "video",
            "label" to if (fps >= 50) "$labelPrefix ${fps}fps" else labelPrefix,
            "ext" to "mp4",
            "qualityRank" to height,
            "height" to height,
            "filesize" to totalSize
          )
        }
      }
    }

    val sortedAudio = audioByKbps.values
      .sortedBy { (it["qualityRank"] as? Int) ?: 0 }
      .ifEmpty { buildStandardPlaylistAudioFormats() }

    val sortedVideo = videoByHeight.values
      .sortedBy { (it["qualityRank"] as? Int) ?: 0 }
      .ifEmpty { buildStandardPlaylistVideoFormats() }

    return Pair(sortedAudio, sortedVideo)
  }

  private fun buildStandardPlaylistAudioFormats(): List<Map<String, Any?>> = listOf(
    mapOf(
      "id" to "std_audio_64",
      "formatId" to "worstaudio/bestaudio",
      "mediaType" to "audio",
      "label" to "Rápido (64 kbps)",
      "ext" to "mp3",
      "qualityRank" to 64,
      "audioQuality" to "64K",
      "filesize" to 0L
    ),
    mapOf(
      "id" to "std_audio_128",
      "formatId" to "bestaudio[ext=m4a]/bestaudio/best",
      "mediaType" to "audio",
      "label" to "MP3 clásico (128 kbps)",
      "ext" to "mp3",
      "qualityRank" to 128,
      "audioQuality" to "128K",
      "filesize" to 0L
    ),
    mapOf(
      "id" to "std_audio_192",
      "formatId" to "bestaudio[ext=m4a]/bestaudio/best",
      "mediaType" to "audio",
      "label" to "Alta calidad (192 kbps)",
      "ext" to "mp3",
      "qualityRank" to 192,
      "audioQuality" to "192K",
      "filesize" to 0L
    ),
    mapOf(
      "id" to "std_audio_320",
      "formatId" to "bestaudio[ext=m4a]/bestaudio/best",
      "mediaType" to "audio",
      "label" to "Máxima calidad (320 kbps)",
      "ext" to "mp3",
      "qualityRank" to 320,
      "audioQuality" to "320K",
      "filesize" to 0L
    )
  )

  private fun buildStandardPlaylistVideoFormats(): List<Map<String, Any?>> = listOf(
    mapOf(
      "id" to "std_video_360",
      "formatId" to "bestvideo[height<=360][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=360]+bestaudio/best[height<=360]/best",
      "mediaType" to "video",
      "label" to "Rápido (360p)",
      "ext" to "mp4",
      "qualityRank" to 360,
      "height" to 360,
      "filesize" to 0L
    ),
    mapOf(
      "id" to "std_video_480",
      "formatId" to "bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=480]+bestaudio/best[height<=480]/best",
      "mediaType" to "video",
      "label" to "Estándar (480p)",
      "ext" to "mp4",
      "qualityRank" to 480,
      "height" to 480,
      "filesize" to 0L
    ),
    mapOf(
      "id" to "std_video_720",
      "formatId" to "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best",
      "mediaType" to "video",
      "label" to "Alta calidad (720p)",
      "ext" to "mp4",
      "qualityRank" to 720,
      "height" to 720,
      "filesize" to 0L
    ),
    mapOf(
      "id" to "std_video_1080",
      "formatId" to "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]/best",
      "mediaType" to "video",
      "label" to "Full HD (1080p)",
      "ext" to "mp4",
      "qualityRank" to 1080,
      "height" to 1080,
      "filesize" to 0L
    )
  )

  // Descarga exclusivamente desde YouTube usando únicamente yt-dlp (+ FFmpeg) y exporta a la carpeta destino
  fun downloadMedia(
    context: Context,
    taskId: String,
    rawUrl: String,
    formatId: String,
    mediaType: String,
    audioQuality: String?,
    audioFormat: String? = null,
    targetDisplayPath: String,
    headers: Map<String, String>? = null,
    directStreamUrl: String? = null,
    metadataTitle: String? = null,
    metadataArtist: String? = null,
    metadataAlbum: String? = null,
    metadataArtworkUrl: String? = null,
    onProgress: (Float, Long, String) -> Unit
  ): Map<String, Any?> {
    val url = normalizeYouTubeUrl(rawUrl)
    if (!isAllowedYouTubeUrl(url)) {
      return mapOf(
        "ok" to false,
        "errorCode" to "UNSUPPORTED_URL",
        "errorMessage" to "Solo se permiten descargas de YouTube mediante yt-dlp."
      )
    }

    if (!isNetworkAvailable(context)) {
      return mapOf(
        "ok" to false,
        "errorCode" to "NO_INTERNET",
        "errorMessage" to "Sin conexión a internet. Verifica tu red e intenta de nuevo."
      )
    }

    val freeSpace = getAvailableSpaceBytes(context.cacheDir)
    if (freeSpace < 25L * 1024L * 1024L) {
      return mapOf(
        "ok" to false,
        "errorCode" to "NO_SPACE",
        "errorMessage" to "Espacio insuficiente en el dispositivo para completar la descarga."
      )
    }

    val tempDir = File(context.cacheDir, "snow_dl_${taskId.replace(Regex("[^a-zA-Z0-9_-]"), "_")}")
    if (tempDir.exists()) tempDir.deleteRecursively()
    tempDir.mkdirs()

    return try {
      ensureInitialized(context)

      val strategies = buildYouTubeStrategies()
      var lastError: Exception? = null
      var succeeded = false
      var didForceUpdate = false

      var idx = 0
      while (idx < strategies.size) {
        val strategy = strategies[idx]
        tempDir.listFiles()?.forEach { it.deleteRecursively() }
        try {
          runYtDlpDownloadRequest(
            targetUrl = url,
            tempDir = tempDir,
            taskId = taskId,
            formatId = formatId,
            mediaType = mediaType,
            audioQuality = audioQuality,
            audioFormat = audioFormat,
            metadataTitle = metadataTitle,
            metadataArtist = metadataArtist,
            metadataAlbum = metadataAlbum,
            strategy = strategy,
            onProgress = onProgress
          )
          if (findDownloadedTempFile(tempDir) != null) {
            lastWorkingStrategyName = strategy.name
            succeeded = true
            break
          }
        } catch (e: Exception) {
          lastError = e
          val msgLow = buildCauseChain(e).lowercase(Locale.US)
          if (msgLow.contains("canceled") || msgLow.contains("cancelled") || msgLow.contains("destroyed")) {
            throw e
          }
          Log.w(TAG, "downloadMedia fallo (strategy=${strategy.name}): ${buildCauseChain(e)}")
          if (!didForceUpdate && isRetryableYouTubeError(e)) {
            didForceUpdate = true
            if (maybeUpdateYtDlp(context, force = true)) {
              continue
            }
          }
        }
        idx++
      }

      if (!succeeded && lastError != null) {
        throw lastError
      }

      val downloadedFile = findDownloadedTempFile(tempDir)
        ?: return mapOf(
          "ok" to false,
          "errorCode" to "EMPTY_OUTPUT",
          "errorMessage" to "yt-dlp no generó el archivo de salida tras la descarga."
        )

      val exported = exportDownloadedFile(
        context = context,
        sourceFile = downloadedFile,
        mediaType = mediaType,
        targetDisplayPath = targetDisplayPath
      )

      if (exported == null) {
        return mapOf(
          "ok" to false,
          "errorCode" to "PERMISSION_DENIED",
          "errorMessage" to "No se pudo guardar el archivo en la carpeta seleccionada. Revisa permisos."
        )
      }

      mapOf(
        "ok" to true,
        "filePath" to exported.first,
        "fileName" to exported.second
      )
    } catch (e: Exception) {
      val (code, msg) = classifyError(e, context)
      mapOf(
        "ok" to false,
        "errorCode" to code,
        "errorMessage" to msg
      )
    } finally {
      try {
        tempDir.deleteRecursively()
      } catch (_: Exception) { }
    }
  }

  private fun sanitizeMetadataArg(value: String): String {
    return value
      .replace("\r", " ")
      .replace("\n", " ")
      .replace("\\", "\\\\")
      .replace("\"", "\\\"")
      .trim()
  }

  private fun sanitizeOutputBaseName(value: String): String {
    return value
      .replace(Regex("[\\\\/:*?\"<>|\\r\\n]"), "_")
      .trim()
      .take(100)
  }

  private fun resolveSupportedAudioFormat(raw: String?): String {
    val clean = raw?.trim()?.lowercase(Locale.US) ?: return "mp3"
    return when (clean) {
      "mp3", "m4a", "opus", "flac", "wav", "ogg" -> clean
      else -> "mp3"
    }
  }

  private fun runYtDlpDownloadRequest(
    targetUrl: String,
    tempDir: File,
    taskId: String,
    formatId: String,
    mediaType: String,
    audioQuality: String?,
    audioFormat: String?,
    metadataTitle: String?,
    metadataArtist: String?,
    metadataAlbum: String?,
    strategy: YouTubeClientStrategy,
    onProgress: (Float, Long, String) -> Unit
  ) {
    val customBaseName = metadataTitle?.let { sanitizeOutputBaseName(it) }?.takeIf { it.isNotBlank() }
    val outputTemplate = if (customBaseName != null) {
      File(tempDir, "$customBaseName.%(ext)s").absolutePath
    } else {
      File(tempDir, "%(title).110B.%(ext)s").absolutePath
    }

    val request = YoutubeDLRequest(targetUrl).apply {
      addOption("--no-playlist")
      addOption("--no-warnings")
      addOption("--no-check-certificates")
      addOption("--geo-bypass")
      addOption("--force-ipv4")
      addOption("--retries", "3")
      addOption("--fragment-retries", "3")
      addOption("--newline")
      addOption("--restrict-filenames")
      applyStrategyToRequest(this, strategy)
      addOption("-o", outputTemplate)

      if (mediaType == "audio") {
        val targetAudioFmt = resolveSupportedAudioFormat(audioFormat)
        addOption("-f", formatId.ifBlank { "bestaudio[ext=m4a]/bestaudio/best" })
        addOption("-x")
        addOption("--audio-format", targetAudioFmt)
        addOption("--audio-quality", audioQuality ?: "128K")
        if (targetAudioFmt != "wav") {
          addOption("--embed-thumbnail")
        }
        addOption("--add-metadata")

        val metaArgs = mutableListOf<String>()
        if (!metadataTitle.isNullOrBlank()) {
          metaArgs.add("-metadata \"title=${sanitizeMetadataArg(metadataTitle)}\"")
        }
        if (!metadataArtist.isNullOrBlank()) {
          metaArgs.add("-metadata \"artist=${sanitizeMetadataArg(metadataArtist)}\"")
        }
        if (!metadataAlbum.isNullOrBlank()) {
          metaArgs.add("-metadata \"album=${sanitizeMetadataArg(metadataAlbum)}\"")
        }
        if (metaArgs.isNotEmpty()) {
          addOption("--postprocessor-args", "Metadata:${metaArgs.joinToString(" ")}")
        }
      } else {
        addOption("-f", formatId.ifBlank { "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best" })
        addOption("--merge-output-format", "mp4")
      }
    }

    YoutubeDL.getInstance().execute(request, taskId) { progress, etaInSeconds, line ->
      onProgress(progress, etaInSeconds, line)
    }
  }

  private fun findDownloadedTempFile(tempDir: File): File? {
    return tempDir.listFiles()
      ?.filter { f ->
        f.isFile &&
          f.length() > 0L &&
          !f.name.endsWith(".part") &&
          !f.name.endsWith(".ytdl") &&
          !f.name.endsWith(".temp") &&
          !f.name.endsWith(".jpg") &&
          !f.name.endsWith(".jpeg") &&
          !f.name.endsWith(".webp") &&
          !f.name.endsWith(".png")
      }
      ?.sortedByDescending { it.length() }
      ?.firstOrNull()
  }

  private fun mimeTypeForFile(fileName: String, mediaType: String): String {
    val ext = fileName.substringAfterLast('.', "").lowercase(Locale.US)
    return when (ext) {
      "mp3" -> "audio/mpeg"
      "m4a" -> "audio/mp4"
      "opus" -> "audio/opus"
      "ogg" -> "audio/ogg"
      "flac" -> "audio/flac"
      "wav" -> "audio/wav"
      "mp4" -> "video/mp4"
      "mkv" -> "video/x-matroska"
      "webm" -> if (mediaType == "audio") "audio/webm" else "video/webm"
      else -> if (mediaType == "audio") "audio/mpeg" else "video/mp4"
    }
  }

  private fun exportDownloadedFile(
    context: Context,
    sourceFile: File,
    mediaType: String,
    targetDisplayPath: String
  ): Pair<String, String>? {
    val canUseDirect = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      Environment.isExternalStorageManager()
    } else {
      ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.WRITE_EXTERNAL_STORAGE
      ) == PackageManager.PERMISSION_GRANTED
    }

    if (canUseDirect) {
      try {
        val destDir = resolveTargetDirectory(targetDisplayPath)
        if (destDir.exists() || destDir.mkdirs()) {
          val destFile = resolveUniqueFile(destDir, sourceFile.name)
          FileInputStream(sourceFile).use { input ->
            FileOutputStream(destFile).use { output -> input.copyTo(output) }
          }
          MediaScannerConnection.scanFile(
            context.applicationContext,
            arrayOf(destFile.absolutePath),
            arrayOf(mimeTypeForFile(destFile.name, mediaType)),
            null
          )
          return Pair(destFile.absolutePath, destFile.name)
        }
      } catch (e: Exception) {
        Log.w(TAG, "Fallo escritura directa, intentando SAF/MediaStore: ${e.message}")
      }
    }

    val safTreeUri = getPersistedSafTreeUri(context)
    if (safTreeUri != null) {
      val safResult = exportToSafTree(context, safTreeUri, sourceFile, mediaType, targetDisplayPath)
      if (safResult != null) return safResult
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      return exportToMediaStore(context, sourceFile, mediaType)
    }

    return null
  }

  private fun resolveUniqueFile(dir: File, originalName: String): File {
    var candidate = File(dir, originalName)
    if (!candidate.exists()) return candidate
    val base = originalName.substringBeforeLast('.', originalName)
    val ext = originalName.substringAfterLast('.', "")
    var index = 1
    while (candidate.exists() && index < 500) {
      val nextName = if (ext.isNotEmpty()) "${base}_($index).$ext" else "${base}_($index)"
      candidate = File(dir, nextName)
      index++
    }
    return candidate
  }

  private fun exportToSafTree(
    context: Context,
    treeUri: Uri,
    sourceFile: File,
    mediaType: String,
    targetDisplayPath: String
  ): Pair<String, String>? {
    return try {
      val rootDocId = DocumentsContract.getTreeDocumentId(treeUri)
      val treeTail = rootDocId.substringAfterLast(':').substringAfterLast('/').trim()
      val rawSegments = cleanRelativePath(targetDisplayPath)
        .split('/')
        .map { it.trim() }
        .filter { it.isNotEmpty() }

      val matchIdx = rawSegments.indexOfLast { it.equals(treeTail, ignoreCase = true) }
      val subSegments = if (matchIdx >= 0) {
        rawSegments.drop(matchIdx + 1)
      } else {
        listOf(if (mediaType == "audio") "Snow beats audio" else "Snow beats video")
      }

      var currentParentDocId = rootDocId
      for (seg in subSegments) {
        val nextId = findOrCreateSafSubdir(context, treeUri, currentParentDocId, seg)
        if (nextId != null) {
          currentParentDocId = nextId
        }
      }

      val parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, currentParentDocId)
      val mime = mimeTypeForFile(sourceFile.name, mediaType)
      val createdUri = DocumentsContract.createDocument(
        context.contentResolver,
        parentUri,
        mime,
        sourceFile.name
      ) ?: return null

      context.contentResolver.openOutputStream(createdUri)?.use { output ->
        FileInputStream(sourceFile).use { input -> input.copyTo(output) }
      } ?: return null

      val createdDocId = try { DocumentsContract.getDocumentId(createdUri) } catch (_: Exception) { null }
      if (createdDocId != null && createdDocId.startsWith("primary:")) {
        val realPath = "/storage/emulated/0/" + createdDocId.removePrefix("primary:")
        MediaScannerConnection.scanFile(
          context.applicationContext,
          arrayOf(realPath),
          arrayOf(mime),
          null
        )
        return Pair(realPath, sourceFile.name)
      }

      Pair(createdUri.toString(), sourceFile.name)
    } catch (e: Exception) {
      Log.w(TAG, "Error exportando a SAF: ${e.message}", e)
      null
    }
  }

  private fun findOrCreateSafSubdir(
    context: Context,
    treeUri: Uri,
    parentDocId: String,
    folderName: String
  ): String? {
    val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId)
    try {
      context.contentResolver.query(
        childrenUri,
        arrayOf(
          DocumentsContract.Document.COLUMN_DOCUMENT_ID,
          DocumentsContract.Document.COLUMN_DISPLAY_NAME,
          DocumentsContract.Document.COLUMN_MIME_TYPE
        ),
        null,
        null,
        null
      )?.use { cursor ->
        while (cursor.moveToNext()) {
          val docId = cursor.getString(0)
          val name = cursor.getString(1)
          val mime = cursor.getString(2)
          if (mime == DocumentsContract.Document.MIME_TYPE_DIR &&
            name.equals(folderName, ignoreCase = true)
          ) {
            return docId
          }
        }
      }
    } catch (_: Exception) { }

    return try {
      val parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, parentDocId)
      val createdUri = DocumentsContract.createDocument(
        context.contentResolver,
        parentUri,
        DocumentsContract.Document.MIME_TYPE_DIR,
        folderName
      )
      createdUri?.let { DocumentsContract.getDocumentId(it) }
    } catch (_: Exception) {
      null
    }
  }

  private fun exportToMediaStore(
    context: Context,
    sourceFile: File,
    mediaType: String
  ): Pair<String, String>? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null
    return try {
      val mime = mimeTypeForFile(sourceFile.name, mediaType)
      val collection = if (mediaType == "audio") {
        MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
      } else {
        MediaStore.Video.Media.EXTERNAL_CONTENT_URI
      }
      val relativeDir = if (mediaType == "audio") {
        "${Environment.DIRECTORY_MUSIC}/Snow beats/Snow beats audio"
      } else {
        "${Environment.DIRECTORY_MOVIES}/Snow beats/Snow beats video"
      }

      val values = ContentValues().apply {
        put(MediaStore.MediaColumns.DISPLAY_NAME, sourceFile.name)
        put(MediaStore.MediaColumns.MIME_TYPE, mime)
        put(MediaStore.MediaColumns.RELATIVE_PATH, relativeDir)
        put(MediaStore.MediaColumns.IS_PENDING, 1)
      }

      val insertedUri = context.contentResolver.insert(collection, values) ?: return null
      context.contentResolver.openOutputStream(insertedUri)?.use { output ->
        FileInputStream(sourceFile).use { input -> input.copyTo(output) }
      } ?: return null

      val doneValues = ContentValues().apply {
        put(MediaStore.MediaColumns.IS_PENDING, 0)
      }
      context.contentResolver.update(insertedUri, doneValues, null, null)

      Pair("$relativeDir/${sourceFile.name}", sourceFile.name)
    } catch (e: Exception) {
      Log.e(TAG, "Error exportando a MediaStore: ${e.message}", e)
      null
    }
  }

  fun cancelDownload(taskId: String): Boolean {
    return try {
      YoutubeDL.getInstance().destroyProcessById(taskId)
    } catch (_: Exception) {
      false
    }
  }

  private fun classifyError(
    e: Exception,
    context: Context
  ): Pair<String, String> {
    val fullMsg = buildCauseChain(e)
    val raw = fullMsg.lowercase(Locale.US)
    return when {
      raw.contains("libpython.zip.so") || raw.contains("uselegacypackaging") ->
        Pair("INIT_FAILED", fullMsg)

      raw.contains("canceled") || raw.contains("cancelled") || raw.contains("destroyed") || raw.contains("interrupted") ->
        Pair("CANCELLED", "Descarga cancelada por el usuario.")

      raw.contains("no space") || raw.contains("enospc") || raw.contains("disk full") ->
        Pair("NO_SPACE", "Sin espacio disponible en el disco del dispositivo.")

      !isNetworkAvailable(context) ||
        raw.contains("unable to download webpage") ||
        raw.contains("unknownhost") ||
        raw.contains("failed to resolve") ||
        raw.contains("network is unreachable") ||
        raw.contains("timed out") ||
        raw.contains("connection reset") ||
        raw.contains("socket") ->
        Pair("NO_INTERNET", "Error de conexión a internet o tiempo de espera agotado.")

      raw.contains("permission denied") || raw.contains("eacces") || raw.contains("read-only file system") ->
        Pair("PERMISSION_DENIED", "Permiso de escritura denegado en la ruta de destino.")

      raw.contains("requested format is not available") ->
        Pair("FORMAT_UNAVAILABLE", "La calidad elegida no está disponible en YouTube para este video. Prueba otra calidad.")

      raw.contains("403") || raw.contains("forbidden") ->
        Pair(
          "HTTP_403",
          "YouTube rechazó temporalmente la descarga (HTTP 403). Reintenta o elige otra calidad."
        )

      raw.contains("confirm you're not a bot") ||
        raw.contains("sign in") ||
        raw.contains("login required") ||
        raw.contains("cookies") ->
        Pair(
          "LOGIN_REQUIRED",
          "YouTube bloqueó temporalmente esta petición con verificación anti-bot. Intenta de nuevo en unos momentos."
        )

      raw.contains("private video") ||
        raw.contains("video unavailable") ||
        raw.contains("removed") ||
        raw.contains("404") ->
        Pair("PRIVATE_OR_UNAVAILABLE", "El video de YouTube es privado, fue eliminado o no está disponible.")

      raw.contains("429") || raw.contains("too many requests") ->
        Pair("RATE_LIMITED", "YouTube limitó temporalmente las peticiones (HTTP 429). Intenta más tarde.")

      raw.contains("unsupported url") ->
        Pair("UNSUPPORTED_URL", "URL de YouTube no reconocida por yt-dlp.")

      else ->
        Pair("UNKNOWN", "Error de yt-dlp: ${fullMsg.take(220)}")
    }
  }
}
