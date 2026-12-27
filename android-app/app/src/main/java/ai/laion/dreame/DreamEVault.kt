package ai.laion.dreame

import android.content.Context
import android.util.Base64
import android.util.Log
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.zip.Deflater
import java.util.zip.Inflater

/**
 * Private app-internal offline media vault for Dream-E.
 *
 * All images (scene renders, portraits, 4-view character style sheets) and
 * 24 kHz MP3 voiceovers are stored strictly inside Android's app-private
 * `context.filesDir/vault/` directory:
 *   - Completely hidden from Android MediaStore / Photo Gallery
 *   - Unreadable by other apps and normal file explorers
 *   - Contains a `.nomedia` guard file
 *   - Stored in opaque `.dme` containers (magic header + MIME metadata +
 *     zlib-compressed, per-device XOR-masked payload; zero raw JPEG/PNG/MP3 signatures)
 */
class DreamEVault(context: Context) {

    data class VaultEntry(val mimeType: String, val bytes: ByteArray)
    data class VaultStats(val count: Int, val totalBytes: Long)

    companion object {
        private const val TAG = "DreamEVault"
        private const val MAGIC = "DMEV1"
        private const val PREFS_NAME = "dreame_vault_meta"
        private const val KEY_MASK = "vault_mask_v1"
    }

    private val vaultDir: File = File(context.filesDir, "vault").apply {
        if (!exists()) mkdirs()
        // Extra guard against any media indexer ever scanning this folder
        val noMedia = File(this, ".nomedia")
        if (!noMedia.exists()) {
            try {
                noMedia.createNewFile()
            } catch (_: Throwable) {
            }
        }
    }

    private val maskKey: ByteArray = run {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val existing = prefs.getString(KEY_MASK, null)
        if (!existing.isNullOrBlank()) {
            Base64.decode(existing, Base64.NO_WRAP)
        } else {
            val fresh = ByteArray(32)
            SecureRandom().nextBytes(fresh)
            prefs.edit().putString(KEY_MASK, Base64.encodeToString(fresh, Base64.NO_WRAP)).commit()
            fresh
        }
    }

    private fun hashId(assetId: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        val digest = md.digest(assetId.toByteArray(StandardCharsets.UTF_8))
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            sb.append(String.format("%02x", b.toInt() and 0xFF))
        }
        return sb.toString()
    }

    private fun fileFor(assetId: String): File = File(vaultDir, "${hashId(assetId)}.dme")

    private fun xorTransform(data: ByteArray): ByteArray {
        val out = ByteArray(data.size)
        val kLen = maskKey.size
        for (i in data.indices) {
            out[i] = (data[i].toInt() xor maskKey[i % kLen].toInt()).toByte()
        }
        return out
    }

    private fun compress(raw: ByteArray): ByteArray {
        val deflater = Deflater(Deflater.BEST_SPEED)
        deflater.setInput(raw)
        deflater.finish()
        val out = ByteArrayOutputStream(raw.size)
        val buf = ByteArray(8192)
        while (!deflater.finished()) {
            val count = deflater.deflate(buf)
            if (count <= 0) break
            out.write(buf, 0, count)
        }
        deflater.end()
        return out.toByteArray()
    }

    private fun decompress(compressed: ByteArray): ByteArray {
        val inflater = Inflater()
        inflater.setInput(compressed)
        val out = ByteArrayOutputStream(compressed.size * 2)
        val buf = ByteArray(8192)
        while (!inflater.finished()) {
            val count = inflater.inflate(buf)
            if (count <= 0) {
                if (inflater.needsInput() || inflater.needsDictionary()) break
            } else {
                out.write(buf, 0, count)
            }
        }
        inflater.end()
        return out.toByteArray()
    }

    fun has(assetId: String): Boolean {
        if (assetId.isBlank()) return false
        val f = fileFor(assetId)
        return f.exists() && f.length() > 7
    }

    fun put(assetId: String, rawBytes: ByteArray, mimeType: String): Boolean {
        if (assetId.isBlank() || rawBytes.isEmpty()) return false
        return try {
            val safeMime = mimeType.ifBlank { "application/octet-stream" }.take(255)
            val mimeBytes = safeMime.toByteArray(StandardCharsets.UTF_8)
            val compressed = compress(rawBytes)
            val masked = xorTransform(compressed)

            val target = fileFor(assetId)
            val tmp = File(vaultDir, "${target.name}.${System.nanoTime()}.tmp")
            FileOutputStream(tmp).use { fos ->
                fos.write(MAGIC.toByteArray(StandardCharsets.US_ASCII))
                fos.write((mimeBytes.size shr 8) and 0xFF)
                fos.write(mimeBytes.size and 0xFF)
                fos.write(mimeBytes)
                fos.write(masked)
                fos.fd.sync()
            }
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
            true
        } catch (t: Throwable) {
            Log.w(TAG, "put failed for $assetId", t)
            false
        }
    }

    fun putBase64(assetId: String, base64Data: String, mimeType: String): Boolean {
        return try {
            val clean = base64Data.substringAfter(',', base64Data)
            val raw = Base64.decode(clean, Base64.DEFAULT)
            put(assetId, raw, mimeType)
        } catch (t: Throwable) {
            Log.w(TAG, "putBase64 failed for $assetId", t)
            false
        }
    }

    fun read(assetId: String): VaultEntry? {
        if (assetId.isBlank()) return null
        val f = fileFor(assetId)
        if (!f.exists() || f.length() < 8) return null
        return try {
            val all = f.readBytes()
            val magic = String(all, 0, 5, StandardCharsets.US_ASCII)
            if (magic != MAGIC) return null
            val mimeLen = ((all[5].toInt() and 0xFF) shl 8) or (all[6].toInt() and 0xFF)
            if (7 + mimeLen >= all.size) return null
            val mime = String(all, 7, mimeLen, StandardCharsets.UTF_8)
            val masked = all.copyOfRange(7 + mimeLen, all.size)
            val compressed = xorTransform(masked)
            val raw = decompress(compressed)
            VaultEntry(mime, raw)
        } catch (t: Throwable) {
            Log.w(TAG, "read failed for $assetId", t)
            null
        }
    }

    fun getDataUrl(assetId: String): String {
        val entry = read(assetId) ?: return ""
        val b64 = Base64.encodeToString(entry.bytes, Base64.NO_WRAP)
        return "data:${entry.mimeType};base64,$b64"
    }

    fun delete(assetId: String): Boolean {
        val f = fileFor(assetId)
        return !f.exists() || f.delete()
    }

    fun stats(): VaultStats {
        val files = vaultDir.listFiles { file -> file.isFile && file.name.endsWith(".dme") }
            ?: return VaultStats(0, 0L)
        var total = 0L
        for (f in files) total += f.length()
        return VaultStats(files.size, total)
    }

    fun clear(): Boolean {
        val files = vaultDir.listFiles { file -> file.isFile && file.name.endsWith(".dme") }
            ?: return true
        var ok = true
        for (f in files) {
            if (!f.delete()) ok = false
        }
        return ok
    }
}
