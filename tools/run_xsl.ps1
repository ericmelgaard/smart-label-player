# Reference renderer: runs an AIMS Layout Designer XSL against an <articles page="N"> XML.
# Stands in for the Java extension dgext:getTextWidth (com.diatoz.graphics.GraphicsUtils)
# with a System.Drawing text measurement.
param([string]$Xsl, [string]$Xml, [string]$Out)
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing, System.Xml -TypeDefinition @"
public class GraphicsUtils {
  public int calls = 0;
  public double getTextWidth(object letterSpacing, object text, object family, object weight, object style, double size) {
    calls++;
    string t = AsString(text);
    string fam = AsString(family).Trim('\'', '"');
    double w = 0; double.TryParse(AsString(weight).TrimEnd('f'), out w);
    double s = 0; double.TryParse(AsString(style).TrimEnd('f'), out s);
    System.Drawing.FontStyle fs = System.Drawing.FontStyle.Regular;
    if (w >= 1.5) fs |= System.Drawing.FontStyle.Bold;
    if (s > 0) fs |= System.Drawing.FontStyle.Italic;
    using (var bmp = new System.Drawing.Bitmap(1, 1))
    using (var g = System.Drawing.Graphics.FromImage(bmp))
    using (var f = new System.Drawing.Font(fam, (float)size, fs, System.Drawing.GraphicsUnit.Pixel)) {
      var sz = g.MeasureString(t, f, int.MaxValue, System.Drawing.StringFormat.GenericTypographic);
      double ls = 0; double.TryParse(AsString(letterSpacing), out ls);
      return sz.Width + ls * size * t.Length;
    }
  }
  static string AsString(object o) {
    var it = o as System.Xml.XPath.XPathNodeIterator;
    if (it != null) return it.MoveNext() ? it.Current.Value : "";
    return System.Convert.ToString(o, System.Globalization.CultureInfo.InvariantCulture);
  }
}
"@
# Normalize Xalan-only syntax: Java float literals such as select="1.0f" are not valid XPath.
$src = [IO.File]::ReadAllText($Xsl)
$src = [regex]::Replace($src, 'select="(-?\d+(?:\.\d+)?)[fF]"', 'select="$1"')
$settings = New-Object System.Xml.Xsl.XsltSettings($true, $true)
$xslt = New-Object System.Xml.Xsl.XslCompiledTransform
$xslt.Load([System.Xml.XmlReader]::Create((New-Object IO.StringReader($src))), $settings, (New-Object System.Xml.XmlUrlResolver))
$xargs = New-Object System.Xml.Xsl.XsltArgumentList
$gu = New-Object GraphicsUtils
$xargs.AddExtensionObject("xalan://com.diatoz.graphics.GraphicsUtils", $gu)
$w = [System.Xml.XmlWriter]::Create($Out)
$xslt.Transform($Xml, $xargs, $w); $w.Close()
"getTextWidth calls: $($gu.calls)"
