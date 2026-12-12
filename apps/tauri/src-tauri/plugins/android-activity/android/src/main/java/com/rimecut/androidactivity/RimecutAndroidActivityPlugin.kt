package com.rimecut.androidactivity

import android.app.Activity
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

@InvokeArg
class MediaPickerArgs {
  lateinit var token: String
  var multiple: Boolean = false
  lateinit var mimeTypes: Array<String>
}

@InvokeArg
class ExportPickerArgs {
  lateinit var token: String
  lateinit var defaultName: String
  lateinit var mimeType: String
}

@InvokeArg
class UriArgs {
  lateinit var uri: String
}

@InvokeArg
class CompleteUriArgs {
  lateinit var uri: String
  var delete: Boolean = false
}

@TauriPlugin
class RimecutAndroidActivityPlugin(private val activity: Activity) : Plugin(activity) {
  private var activityGeneration = 0L
  private val contentResolver = activity.applicationContext.contentResolver
  private val pickerGate = PickerGenerationGate()
  private val grantJournal = ExportGrantJournal(activity)
  private val resultProcessor = CreateDocumentResultProcessor(contentResolver)
  private val outputUriGate = OutputUriCapabilityGate()
  private val mediaUriGate = MediaUriCapabilityGate { candidate ->
    val uri = Uri.parse(candidate)
    contentResolver.persistedUriPermissions.any {
      it.uri == uri && it.isReadPermission
    }
  }
  private val descriptorBridge = DescriptorTransferBridge(contentResolver)

  override fun load(webView: WebView) {
    activityGeneration = nextActivityGeneration.incrementAndGet()
    pickerGate.onLoadOrResume(activityGeneration)
    nativeActivityLifecycle(activity.applicationContext, "load", activityGeneration, false)
    reconcileActivityLostPickers()
    reconcileProcessDeathGrant()
  }

  override fun onResume() {
    pickerGate.onLoadOrResume(activityGeneration)
    nativeActivityLifecycle(activity.applicationContext, "onResume", activityGeneration, false)
    reconcileActivityLostPickers()
    reconcileProcessDeathGrant()
  }

  override fun onStop() {
    nativeActivityLifecycle(activity.applicationContext, "onStop", activityGeneration, false)
  }

  override fun onDestroy() {
    pickerGate.onDestroy(activityGeneration, activity.isChangingConfigurations)
    nativeActivityLifecycle(
      activity.applicationContext,
      "onDestroy",
      activityGeneration,
      activity.isChangingConfigurations,
    )
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    nativeActivityLifecycle(
      activity.applicationContext,
      "onConfigurationChanged",
      activityGeneration,
      false,
    )
  }

  @Command
  fun openMediaPicker(invoke: Invoke) {
    val args = invoke.parseArgs(MediaPickerArgs::class.java)
    if (!pickerGate.begin(args.token, activityGeneration) ||
      !nativeBeginPicker(args.token, activityGeneration)
    ) {
      pickerGate.abortBegin(args.token)
      invoke.reject("picker token already has a terminal result")
      return
    }
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
      addCategory(Intent.CATEGORY_OPENABLE)
      type = "*/*"
      putExtra(Intent.EXTRA_MIME_TYPES, args.mimeTypes)
      putExtra(Intent.EXTRA_ALLOW_MULTIPLE, args.multiple)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
    }
    startActivityForResult(invoke, intent, "mediaPickerResult")
  }

  @ActivityCallback
  fun mediaPickerResult(invoke: Invoke, result: ActivityResult) {
    val args = invoke.parseArgs(MediaPickerArgs::class.java)
    if (!pickerGate.acceptCallback(args.token, activityGeneration) ||
      !nativePickerResult(args.token, activityGeneration)
    ) {
      invoke.reject("stale activity callback")
      return
    }
    val data = result.data
    if (result.resultCode != Activity.RESULT_OK || data == null) {
      nativePickerCancelled(args.token, activityGeneration)
      invoke.reject("Media picker cancelled")
      return
    }
    val uris = mutableListOf<Uri>()
    data.data?.let(uris::add)
    data.clipData?.let { clip ->
      for (index in 0 until clip.itemCount) uris += clip.getItemAt(index).uri
    }
    if (uris.isEmpty()) {
      invoke.reject("Media picker returned no URIs")
      return
    }
    try {
      val rawFlags = data.flags
      val persistable = rawFlags and Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION != 0
      val grantDispositions = uris.associateWith { uri ->
        if (!persistable) {
          "not-persistable"
        } else {
          try {
            contentResolver.takePersistableUriPermission(
              uri,
              rawFlags and Intent.FLAG_GRANT_READ_URI_PERMISSION,
            )
            val verified = contentResolver.persistedUriPermissions.any {
              it.uri == uri && it.isReadPermission
            }
            if (verified) "persisted" else "ephemeral"
          } catch (_: SecurityException) {
            "ephemeral"
          }
        }
      }
      mediaUriGate.register(uris.map(Uri::toString))
      val grants = JSArray()
      for (uri in uris) {
        var displayName: String? = null
        var size: Long? = null
        contentResolver.query(
          uri,
          arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
          null,
          null,
          null,
        )?.use { cursor ->
          if (cursor.moveToFirst()) {
            val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (nameIndex >= 0 && !cursor.isNull(nameIndex)) {
              displayName = cursor.getString(nameIndex)
            }
            val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
            if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) {
              size = cursor.getLong(sizeIndex)
            }
          }
        }
        grants.put(JSObject().apply {
          put("uri", uri.toString())
          put("capabilityId", uri.toString())
          put("grantDisposition", grantDispositions.getValue(uri))
          put("displayName", displayName)
          put("mimeType", contentResolver.getType(uri))
          put("size", size)
        })
      }
      invoke.resolve(JSObject().apply {
        put("uris", JSArray.from(uris.map(Uri::toString).toTypedArray()))
        put("grants", grants)
        put("rawGrantFlags", rawFlags)
      })
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not persist media access")
    }
  }

  @Command
  fun openMediaFileDescriptor(invoke: Invoke) {
    val uri = Uri.parse(invoke.parseArgs(UriArgs::class.java).uri)
    val uriString = uri.toString()
    if (!mediaUriGate.beginDetach(uriString)) {
      invoke.reject("media URI is not active or already transferred")
      return
    }
    val descriptor = try {
      descriptorBridge.openInput(uri)
    } catch (error: Exception) {
      mediaUriGate.abortDetach(uriString)
      invoke.reject(error.message ?: "Could not open media input")
      return
    }
    mediaUriGate.finishDetach(uriString)
    invoke.resolve(descriptor.toJsObject())
  }

  @Command
  fun openExportPicker(invoke: Invoke) {
    val args = invoke.parseArgs(ExportPickerArgs::class.java)
    if (!pickerGate.begin(args.token, activityGeneration) ||
      !nativeBeginPicker(args.token, activityGeneration)
    ) {
      pickerGate.abortBegin(args.token)
      invoke.reject("picker token already has a terminal result")
      return
    }
    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
      addCategory(Intent.CATEGORY_OPENABLE)
      type = args.mimeType
      putExtra(Intent.EXTRA_TITLE, args.defaultName)
      addFlags(
        Intent.FLAG_GRANT_READ_URI_PERMISSION or
          Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
          Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION,
      )
    }
    startActivityForResult(invoke, intent, "exportPickerResult")
  }

  @ActivityCallback
  fun exportPickerResult(invoke: Invoke, result: ActivityResult) {
    val args = invoke.parseArgs(ExportPickerArgs::class.java)
    android.util.Log.i("RimecutActivity", "export picker callback received")
    if (!pickerGate.acceptCallback(args.token, activityGeneration) ||
      !nativePickerResult(args.token, activityGeneration)
    ) {
      android.util.Log.w("RimecutActivity", "export picker callback rejected as stale")
      invoke.reject("stale activity callback")
      return
    }
    android.util.Log.i("RimecutActivity", "export picker callback accepted")
    val rawData = result.data
    val rawUri = rawData?.data
    if (rawUri != null && !grantJournal.recordAcquirePending(args.token, rawUri.toString(), rawData.flags)) {
      invoke.reject("failed to persist export permission journal")
      return
    }
    when (val captured = resultProcessor.capture(result)) {
      is CapturedCreateDocumentResult.Rejected -> {
        nativePickerCancelled(args.token, activityGeneration)
        invoke.reject(captured.reason)
        return
      }
      is CapturedCreateDocumentResult.Accepted -> {
        if (!grantJournal.recordVerified(
          PendingExportGrant(
            token = args.token,
            uri = captured.uri.toString(),
            rawGrantFlags = captured.rawGrantFlags,
            heldPersistedFlags = captured.grantProbe.heldPersistedFlags,
            permissionDisposition = captured.grantProbe.disposition.name,
            writerPid = android.os.Process.myPid(),
          ),
        )) {
          invoke.reject("failed to persist export grant")
          return
        }
        android.util.Log.i("RimecutActivity", "export picker grant verified")
        invoke.resolve(JSObject().apply {
          put("uri", captured.uri.toString())
          put("rawGrantFlags", captured.rawGrantFlags)
          put("heldPersistedFlags", captured.grantProbe.heldPersistedFlags)
          put("permissionDisposition", captured.grantProbe.disposition.name)
          put("activityGeneration", activityGeneration.toString())
          put("token", args.token)
        })
        android.util.Log.i("RimecutActivity", "export picker callback resolved")
      }
    }
  }

  @Command
  fun openOutputFileDescriptor(invoke: Invoke) {
    val uri = Uri.parse(invoke.parseArgs(UriArgs::class.java).uri)
    if (!grantJournal.canOpenOutput(uri)) {
      invoke.reject("export URI is not an active plugin-issued capability")
      return
    }
    val uriString = uri.toString()
    if (!outputUriGate.beginDetach(uriString)) {
      invoke.reject("export URI already has a detached file descriptor")
      return
    }
    val descriptor = try {
      descriptorBridge.openOutput(uri)
    } catch (error: Exception) {
      outputUriGate.abortDetach(uriString)
      invoke.reject(error.message ?: "Could not open export destination")
      return
    }
    invoke.resolve(descriptor.toJsObject())
  }

  @Command
  fun completeOutputUri(invoke: Invoke) {
    val args = invoke.parseArgs(CompleteUriArgs::class.java)
    val uri = Uri.parse(args.uri)
    if (!grantJournal.hasRecordFor(uri)) {
      invoke.reject("export URI is not an active plugin-issued capability")
      return
    }
    cleanupExecutor.execute {
      try {
        descriptorBridge.completeOutput(uri)
        if (!grantJournal.complete(uri, args.delete, contentResolver)) {
          invoke.reject("export URI cleanup did not reach a terminal state")
          return@execute
        }
        if (!args.delete) {
          contentResolver.notifyChange(uri, null)
        }
        invoke.resolve()
      } catch (error: Exception) {
        invoke.reject(error.message ?: "export URI cleanup failed")
      }
    }
  }

  private external fun nativeActivityLifecycle(
    applicationContext: android.content.Context,
    event: String,
    generation: Long,
    changingConfigurations: Boolean,
  )

  private external fun nativeBeginPicker(token: String, generation: Long): Boolean

  private external fun nativePickerCancelled(token: String, generation: Long)

  private external fun nativePickerResult(token: String, generation: Long): Boolean

  private external fun nativeClaimPendingPicker(generation: Long): String?

  private fun reconcileActivityLostPickers() {
    pickerGate.claimActivityLost(activityGeneration)
    while (nativeClaimPendingPicker(activityGeneration) != null) {
      // The original @ActivityCallback cannot be resumed safely after recreation.
      // The Rust owner records this as a single cancellation for the old token.
    }
  }

  private fun reconcileProcessDeathGrant() {
    val disposition = grantJournal.reconcileAfterRestart(contentResolver)
    if (disposition != GrantRecovery.NoRecord && disposition != GrantRecovery.SameProcess) {
      android.util.Log.i("RimecutActivity", "export grant recovery=$disposition")
    }
  }

  companion object {
    private val nextActivityGeneration = AtomicLong(0)
    private val cleanupExecutor = Executors.newSingleThreadExecutor { runnable ->
      Thread(runnable, "rimecut-export-cleanup").apply { isDaemon = true }
    }
  }
}

private fun DetachedDescriptorMetadata.toJsObject(): JSObject = JSObject().apply {
  put("detachedFd", detachedFd)
  put("offset", offset.toString())
  put("length", length.toString())
  put("ownership", ownership)
}
